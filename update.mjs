// O&U Radar – automatischer Feed
// Läuft täglich über GitHub Actions. Sucht neue Publikationen (PubMed) und
// neue/aktualisierte AWMF-Leitlinien, lässt sie per KI auf Deutsch zusammenfassen
// und schreibt alles nach docs/feed.json. Die App lädt diese Datei.
//
// Benötigt: Node 20+ und EINEN KI-Schlüssel als GitHub-Secret:
//   GEMINI_API_KEY    (kostenlos über Google AI Studio)  – wird bevorzugt
//   ANTHROPIC_API_KEY (Claude, kostenpflichtig)           – Alternative
// Ohne Schlüssel läuft das Script trotzdem – dann ohne Zusammenfassungen.

import { readFile, writeFile } from "node:fs/promises";

const FEED_FILE = "docs/feed.json";
const BLOCK_FILE = "docs/blocked.json";
const API_KEY = process.env.ANTHROPIC_API_KEY || "";
const GEMINI_KEY = process.env.GEMINI_API_KEY || "";
// Kostenlose Gemini-Modelle (Free Tier), in dieser Reihenfolge probiert:
const GEMINI_MODELS = (process.env.OURADAR_GEMINI_MODELS || "gemini-4-hydrogen,gemini-2.5-flash,gemini-2.5-flash-lite").split(",").map(s => s.trim()).filter(Boolean);
const LOCAL_URL = process.env.LOCAL_LLM_URL || "";   // z. B. http://127.0.0.1:8080 (freies Modell im Ablauf)
let LOCAL_OK = false;
const HAS_AI = () => !!(API_KEY || LOCAL_OK || GEMINI_KEY);
const MODEL_SUMMARY = process.env.OURADAR_MODEL_SUMMARY || "claude-haiku-5-5";
const MODEL_SEARCH = process.env.OURADAR_MODEL_SEARCH || "claude-sonnet-5-5";
const MAX_NEW_PER_RUN = 40;
const START = Date.now();
const BUDGET_MIN = Number(process.env.OURADAR_BUDGET_MIN || 70);   // danach keine KI-Zusammenfassungen mehr in diesem Lauf
const MAX_AI_LOCAL = Number(process.env.OURADAR_MAX_AI || 15);       // freies Modell: höchstens so viele Zusammenfassungen pro Lauf
const SUMMARY_TYPES = /^(RCT|Meta-Analyse|Syst\. Review|Leitlinie)$/i; // nur hochwertige Studientypen werden zusammengefasst
const minutes = () => (Date.now() - START) / 60000;      // Kostenbremse: höchstens so viele neue Studien pro Lauf
const MAX_ITEMS = 400;           // so viele Einträge bleiben im Feed
const DAYS_BACK = 10;            // Suchfenster: neu in PubMed aufgenommen oder neu verschlagwortet (Tage)
const MAX_ALTER = 365;           // nur Arbeiten, die höchstens so alt sind (Tage, nach Erscheinungsdatum)
const AWMF_EVERY_DAYS = 7;       // AWMF-Suche nur wöchentlich
const EUTILS = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/";

const HIGH_EV = ' AND (randomized controlled trial[pt] OR meta-analysis[pt] OR guideline[pt] OR practice guideline[pt]) NOT (retracted publication[pt] OR published erratum[pt])';
const BEREICHE = {
  trauma:   '(fracture fixation[mh] OR fractures, bone[mh] OR "fracture-related infection")',
  alter:    '(hip fractures[mh] OR "fragility fracture" OR "geriatric trauma" OR orthogeriatric*)',
  endo:     '(arthroplasty, replacement, hip[mh] OR arthroplasty, replacement, knee[mh])',
  fuss:     '(ankle fractures[mh] OR ankle injuries[mh] OR hallux valgus[mh] OR "ankle osteoarthritis" OR foot deformities[mh])',
  knie:     '(anterior cruciate ligament reconstruction[mh] OR menisci, tibial[mh] OR "cartilage repair" OR athletic injuries[mh])',
  schulter: '(rotator cuff[mh] OR shoulder fractures[mh] OR "shoulder arthroplasty" OR elbow joint[mh])',
  ws:       '(spinal fractures[mh] OR spinal fusion[mh] OR "spine surgery" OR vertebroplasty[mh] OR kyphoplasty[mh])',
  kinder:   '(fractures, bone[mh] AND (child[mh] OR adolescent[mh]))',
  infekt:   '(prosthesis-related infections[mh] OR surgical wound infection[mh] OR "fracture-related infection" OR (venous thromboembolism[mh] AND orthopedic procedures[mh]))'
};
const BEREICH_KEYS = Object.keys(BEREICHE);
// Studienprotokolle und Analysepläne enthalten noch keine Ergebnisse -> nicht in den Feed
const PROTOKOLL = /\b(study protocol|trial protocol|protocol for|statistical analysis plan|analysis plan|rationale and design|design and rationale|study design and methods)\b/i;

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, "utf8")); } catch { return fallback; }
}
function dateStr(daysBack) {
  const d = new Date(Date.now() - daysBack * 864e5);
  return `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}`;
}
async function getText(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { "user-agent": "ouradar-feed/1.0" } });
      if (r.ok) return await r.text();
      log("HTTP", r.status, url.slice(0, 90));
    } catch (e) { log("Netzwerkfehler", e.message); }
    await sleep(1500 * (i + 1));
  }
  throw new Error("Abruf fehlgeschlagen: " + url.slice(0, 90));
}

// ---------- PubMed ----------
const decode = s => s.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&amp;/g, "&").replace(/<\/?(i|b|sup|sub|em|strong|u)>/gi, "").replace(/\s+/g, " ").trim();
const tag = (xml, name) => { const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`)); return m ? decode(m[1]) : ""; };
const tagsAll = (xml, name) => [...xml.matchAll(new RegExp(`<${name}(\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "g"))].map(m => ({ attrs: m[1] || "", text: decode(m[2]) }));
const MON = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };

export function parsePubmedXml(xml) {
  return xml.split("<PubmedArticle>").slice(1).map(a => {
    const pmid = tag(a, "PMID");
    const title = tag(a, "ArticleTitle");
    const journal = tag(a, "ISOAbbreviation") || tag(a, "Title");
    const pubDate = (a.match(/<PubDate>([\s\S]*?)<\/PubDate>/) || [, ""])[1];
    const y = tag(pubDate, "Year") || (tag(pubDate, "MedlineDate").match(/\d{4}/) || [""])[0];
    let m = tag(pubDate, "Month"); m = MON[m] || (/^\d+$/.test(m) ? m.padStart(2, "0") : "");
    const ad = (a.match(/<ArticleDate[^>]*>([\s\S]*?)<\/ArticleDate>/) || [, ""])[1];
    // Datum = wann die Studie tatsächlich erschienen ist (online/PubMed), nicht das Datum des Zeitschriftenhefts
    // (Hefte werden oft vordatiert, z. B. "Jan 2027" schon im November 2026).
    const pd = (a.match(/<PubMedPubDate PubStatus="(?:pubmed|entrez)">([\s\S]*?)<\/PubMedPubDate>/) || [, ""])[1];
    const ym = (blk) => blk ? `${tag(blk, "Year")}-${tag(blk, "Month").padStart(2, "0")}` : "";
    const heute = new Date().toISOString().slice(0, 7);
    const kand = [ym(ad), ym(pd), y ? (m ? `${y}-${m}` : y) : ""].filter(d => d && d <= heute);
    const datum = kand[0] || heute;
    const author = (a.match(/<Author[\s>][\s\S]*?<\/Author>/) || [""])[0];
    const first = tag(author, "LastName") || tag(author, "CollectiveName");
    const types = tagsAll(a, "PublicationType").map(t => t.text);
    const abstract = tagsAll(a, "AbstractText").map(p => { const l = (p.attrs.match(/Label="([^"]*)"/) || [, ""])[1]; return (l ? l + ": " : "") + p.text; }).join("\n");
    const isLL = types.some(t => /Guideline|Consensus/i.test(t));
    const st = types.some(t => /Randomized Controlled Trial/.test(t)) ? "RCT"
      : types.some(t => /Meta-Analysis/.test(t)) ? "Meta-Analyse"
      : types.some(t => /Systematic Review/.test(t)) ? "Syst. Review"
      : isLL ? "Leitlinie" : (types[0] || "Artikel");
    return { pmid, title, journal, y, datum, first, isLL, st, abstract };
  }).filter(x => x.pmid && x.title);
}

async function pubmedNew(knownIds) {
  const found = new Map(); // pmid -> bereich[]
  // Sonntags: Vollständigkeits-Lauf mit größerem Fenster (45 Tage) – fängt Nachzügler, die sonst durchrutschen würden
  const tage = new Date().getUTCDay() === 0 ? 45 : DAYS_BACK;
  for (const key of BEREICH_KEYS) {
    // Wichtig: nach Aufnahme-Datum (edat) bzw. Verschlagwortungs-Datum (mhda) suchen, nicht nach Erscheinungsdatum –
    // viele Arbeiten landen erst Wochen nach dem Erscheinen in PubMed oder bekommen ihre Schlagwörter erst später.
    const fenster = `("${dateStr(tage)}"[edat] : "3000"[edat] OR "${dateStr(tage)}"[mhda] : "3000"[mhda])`;
    const term = `${BEREICHE[key]}${HIGH_EV} AND ${fenster} AND ("${dateStr(MAX_ALTER)}"[dp] : "3000"[dp])`;
    const url = `${EUTILS}esearch.fcgi?db=pubmed&retmode=json&retmax=40&tool=ouradar&term=${encodeURIComponent(term)}`;
    try {
      const ids = JSON.parse(await getText(url)).esearchresult?.idlist || [];
      for (const id of ids) {
        if (knownIds.has("pm" + id)) continue;
        if (!found.has(id)) found.set(id, []);
        found.get(id).push(key);
      }
    } catch (e) { log("PubMed-Suche", key, "fehlgeschlagen:", e.message); }
    await sleep(400); // NCBI: max. 3 Anfragen/Sekunde ohne Schlüssel
  }
  const pmids = [...found.keys()].slice(0, MAX_NEW_PER_RUN);
  if (!pmids.length) return [];
  const xml = await getText(`${EUTILS}efetch.fcgi?db=pubmed&retmode=xml&tool=ouradar&id=${pmids.join(",")}`);
  return parsePubmedXml(xml).map(a => ({ ...a, bereich: found.get(a.pmid) || [] }));
}

// ---------- Claude API ----------
async function claude(body, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    if (r.ok) return await r.json();
    const t = await r.text();
    log("Claude-API", r.status, t.slice(0, 200));
    // Falls das Modell "thinking: disabled" nicht kennt: ohne diesen Parameter erneut versuchen
    if (r.status === 400 && body.thinking && /thinking/i.test(t)) { delete body.thinking; body.max_tokens = Math.max(body.max_tokens, 6000); i--; continue; }
    if (r.status === 400 || r.status === 401 || r.status === 403) throw new Error("Claude-API " + r.status);
    await sleep(5000 * (i + 1));
  }
  throw new Error("Claude-API nicht erreichbar");
}
// ---------- Google Gemini (kostenloser Zugang) ----------
let geminiModelIdx = 0;
async function gemini(prompt, { search = false, json = true } = {}) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const model = GEMINI_MODELS[Math.min(geminiModelIdx, GEMINI_MODELS.length - 1)];
    const body = { contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature: 0.2 } };
    if (search) body.tools = [{ google_search: {} }];
    else if (json) body.generationConfig.responseMimeType = "application/json";
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": GEMINI_KEY }, body: JSON.stringify(body)
    });
    if (r.ok) {
      const j = await r.json();
      const parts = j.candidates?.[0]?.content?.parts || [];
      return parts.map(p => p.text || "").join("\n");
    }
    const t = await r.text();
    log("Gemini", model, r.status, t.slice(0, 160));
    const modelProblem = r.status === 404 || ((r.status === 400 || r.status === 403) && /model|not (found|supported)|free tier|billing/i.test(t));
    if (modelProblem && geminiModelIdx < GEMINI_MODELS.length - 1) { geminiModelIdx++; continue; } // Modell nicht verfügbar -> nächstes
    if (r.status === 429 || r.status >= 500) { await sleep(20000 * (attempt + 1)); continue; }       // Limit erreicht -> warten
    throw new Error("Gemini " + r.status);
  }
  throw new Error("Gemini nicht erreichbar (Limit?)");
}

// ---------- Freies Modell (llama.cpp-Server im GitHub-Ablauf) ----------
async function localHealth() {
  if (!LOCAL_URL) return false;
  try { const r = await fetch(LOCAL_URL + "/health"); return r.ok; } catch { return false; }
}
async function local(prompt) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(LOCAL_URL + "/v1/chat/completions", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          messages: [
            { role: "system", content: "Du bist ein sorgfältiger medizinischer Fachübersetzer. Du gibst ausschließlich Informationen wieder, die im gelieferten Text stehen. Du erfindest nichts. Du antwortest nur mit gültigem JSON." },
            { role: "user", content: prompt }
          ],
          temperature: 0, top_p: 1, max_tokens: 1000, response_format: { type: "json_object" }
        })
      });
      if (r.ok) { const j = await r.json(); return j.choices?.[0]?.message?.content || ""; }
      log("Lokales Modell HTTP", r.status);
    } catch (e) { log("Lokales Modell Fehler", e.message); }
    await sleep(3000);
  }
  throw new Error("Lokales Modell nicht erreichbar");
}

// ---------- Prüfungen gegen erfundene Inhalte ----------
const NUMWORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100, thousand: 1000, single: 1, double: 2, twice: 2, half: 0.5, first: 1, second: 2, third: 3 };
const normNum = x => { let v = x.replace(/\s/g, "").replace(/(\d)[.,](\d{3})(?!\d)/g, "$1$2").replace(",", "."); const n = Number(v); return isFinite(n) ? String(n) : v; };
function numbersIn(text) { return (String(text).match(/\d+(?:[.,]\d+)*(?:[.,]\d+)?/g) || []).map(normNum); }
function sourceNumbers(src) {
  const set = new Set(numbersIn(src));
  for (const [w, n] of Object.entries(NUMWORDS)) if (new RegExp("\\b" + w + "\\b", "i").test(src)) set.add(String(n));
  return set;
}
// Liefert null, wenn der Text sauber ist, sonst den Grund
export function checkAgainstSource(out, src) {
  if (!out) return null;
  const allowed = sourceNumbers(src);
  const bad = numbersIn(out).filter(n => !allowed.has(n));
  if (bad.length) return "Zahl nicht in der Quelle: " + bad.slice(0, 3).join(", ");
  // Empfehlungen nur, wenn die Quelle selbst eine ausspricht
  if (/(empfehl|sollte[n]? |sollen |muss |müssen |indiziert|Therapie der Wahl)/i.test(out) && !/(recommend|should|must|guideline|suggest|advis)/i.test(src))
    return "Empfehlung, die nicht in der Quelle steht";
  if (out.length > 900) return "zu lang";
  return null;
}

// Prüft Satz für Satz: Sätze mit nicht belegten Zahlen/Empfehlungen werden entfernt,
// der Rest bleibt erhalten (statt die ganze Zusammenfassung zu verwerfen).
const splitSaetze = t => String(t || "").trim().split(/(?<=[.!?])\s+(?=[A-ZÄÖÜ0-9„"])/).map(x => x.trim()).filter(Boolean);
export function filterSentences(text, src, maxLen = 700) {
  const keep = [], dropped = [];
  for (const satz of splitSaetze(text)) {
    const grund = checkAgainstSource(satz, src);
    if (grund) { dropped.push(grund); continue; }
    if ((keep.join(" ") + " " + satz).trim().length > maxLen) { dropped.push("gekürzt (Länge)"); break; }
    keep.push(satz);
  }
  return { text: keep.join(" "), dropped };
}

// Einheitlicher Zugang: Claude (falls Schlüssel) > freies Modell > Gemini
async function llm(prompt, { search = false, open = "{" } = {}) {
  if (!API_KEY && LOCAL_OK && !search) {
    return extractJson(await local(prompt), open);
  }
  if (GEMINI_KEY && !API_KEY && search) {
    // Google verbietet, Ergebnisse der Google-Suche (Grounding) zu speichern/weiterzuverbreiten -> AWMF-Suche nur mit Claude
    throw new Error("AWMF-Suche benötigt ANTHROPIC_API_KEY");
  }
  if (GEMINI_KEY && !API_KEY && !search) {
    const out = await gemini(prompt, { search: false });
    await sleep(Number(process.env.OURADAR_SLEEP ?? 7000)); // Free Tier: wenige Anfragen pro Minute
    return extractJson(out, open);
  }
  const res = await claude(search
    ? { model: MODEL_SEARCH, max_tokens: 4000, messages: [{ role: "user", content: prompt }], tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 8 }] }
    : { model: MODEL_SUMMARY, max_tokens: 3000, thinking: { type: "disabled" }, messages: [{ role: "user", content: prompt }] });
  const txt = textOf(res);
  if (!txt.trim()) throw new Error(`Keine Textantwort (stop_reason=${res.stop_reason}, Blöcke=${(res.content || []).map(b => b.type).join("+") || "keine"})`);
  return extractJson(txt, open);
}

const textOf = res => (res.content || []).filter(b => b.type === "text").map(b => b.text).join("\n");
function extractJson(s, open = "{") {
  const close = open === "{" ? "}" : "]";
  const a = s.indexOf(open), b = s.lastIndexOf(close);
  if (a < 0 || b < a) throw new Error("Kein JSON in Antwort");
  return JSON.parse(s.slice(a, b + 1));
}

const SUMMARY_RULES = `Du fasst medizinische Fachpublikationen für Ärztinnen und Ärzte in Orthopädie und Unfallchirurgie (Deutschland) zusammen.
Regeln:
- Gib NUR wieder, was im gelieferten Text steht. Erfinde keine Zahlen, keine Studiendetails, keine Empfehlungen.
- Keine Dosierungen oder Therapieanweisungen, die nicht ausdrücklich in der Quelle stehen.
- Formuliere vorsichtig und sachlich. Bei kleiner Fallzahl, Pilotstudie oder unklarer Aussage weise darauf hin.
- Eigene Worte, keine wörtlichen Sätze aus der Quelle übernehmen.
- Deutsch, prägnant.`;

async function summarizeStudyStrict(a, feedback = []) {
  const hinweis = feedback.length ? `\n\nWICHTIG – Bei einem ersten Versuch waren diese Sätze NICHT durch das Abstract belegt. Solche Aussagen dürfen NICHT vorkommen:\n${feedback.map(f => "- " + f).join("\n")}\nFormuliere nur, was eindeutig im Abstract steht. Lieber weniger und kürzer.` : "";
  const prompt = `Aufgabe: Gib die folgende englische Publikation auf Deutsch wieder. REGELN:
1. Verwende NUR Informationen aus Titel und Abstract unten. Kein Hintergrundwissen, keine eigenen Schlussfolgerungen.
2. Zahlen exakt wie im Abstract übernehmen (nur Dezimalpunkt durch Komma ersetzen). NICHT runden, NICHT umrechnen, NICHT selbst ausrechnen (z. B. keine Gruppengrößen, die nicht dastehen).
3. Keine eigenen Empfehlungen. "fazit" ist besonders wichtig: die Schlussfolgerung der Autoren aus dem Abstract (CONCLUSION/INTERPRETATION), sinngemäß und vollständig übersetzt – inklusive Einschränkungen, die die Autoren selbst nennen. Nichts verstärken, nichts abschwächen.
4. Kurze, einfache Sätze. "worum" höchstens 2 Sätze, "ergebnis" höchstens 3 Sätze. Lieber weniger Zahlen als falsche.
6. Ausnahme zu Regel 3 nur für "aenderung": 1 vorsichtiger Satz, was sich laut dieser Arbeit für die Praxis ändert oder bestätigt wird – nur aus Ergebnis und Fazit des Abstracts abgeleitet, nicht stärker als die Autoren, mit deren Einschränkungen. Wenn das Abstract dafür nichts hergibt: "".
5. Fülle "worum" und "ergebnis" immer aus, sofern das Abstract dazu etwas sagt. Nur wenn es wirklich nichts hergibt: "".

Titel: ${a.title}
Typ: ${a.st}
Abstract:
${a.abstract}

Antworte nur mit JSON:
{"titel": "deutsche Übersetzung des Titels",
 "worum": "Fragestellung, Studiendesign und Fallzahl laut Abstract",
 "ergebnis": "Hauptergebnisse laut Abstract",
 "fazit": "Schlussfolgerung der Autoren laut Abstract",
 "aenderung": "Was ändert sich für die Praxis (1 Satz, siehe Regel 6) oder \"\"",
 "relevant": true oder false (false nur, wenn das Thema nichts mit Orthopädie/Unfallchirurgie zu tun hat),
 "bereich": Liste aus "trauma","alter","endo","fuss","knie","schulter","ws","kinder","infekt"}${hinweis}`;
  const s = await llm(prompt);
  return { titel: s.titel, worum: s.worum || "", ergebnis: s.ergebnis || "", fazit: s.fazit || "", kurz: [s.worum, s.ergebnis].filter(Boolean).join(" "), teile: [s.worum, s.ergebnis], praxis: s.fazit || "", aenderung: s.aenderung || "", relevant: s.relevant, bereich: s.bereich, praxisLabel: "Fazit der Autoren (laut Abstract)" };
}

async function summarizeStudy(a, feedback = []) {
  return summarizeStudyStrict(a, feedback); // immer striktes, quellentreues Format (nur Abstract, Fazit der Autoren)
  const prompt = `${SUMMARY_RULES}

Publikation:
Titel: ${a.title}
Journal: ${a.journal} ${a.y}
Typ: ${a.st}
Abstract:
${a.abstract || "(kein Abstract vorhanden)"}

Antworte nur mit JSON:
{"relevant": true|false (false, wenn für Orthopädie/Unfallchirurgie klinisch kaum relevant),
 "titel": "prägnanter deutscher Titel, max. 110 Zeichen, Studienakronym voran falls vorhanden",
 "kurz": "2–3 Sätze: Fragestellung, Design/Fallzahl, Hauptergebnis mit Zahlen aus dem Abstract",
 "praxis": "1 Satz: Was bedeutet das für die Praxis? Vorsichtig; bei schwacher Evidenz sagen",
 "bereich": ["trauma"|"alter"|"endo"|"fuss"|"knie"|"schulter"|"ws"|"kinder"|"infekt", ...]}`;
  return await llm(prompt);
}

async function awmfNew(knownLL) {
  const prompt = `${SUMMARY_RULES}

Aufgabe: Finde AWMF-Leitlinien aus Orthopädie und Unfallchirurgie (z. B. federführend oder beteiligt: DGOU, DGU, DGOOC, Sektionen wie D.A.F., AE, DWG, AGA, DVSE, Alterstraumatologie, Kindertraumatologie, Frakturassoziierte Infektionen, VTE-Prophylaxe in O&U), die in den letzten 60 Tagen im AWMF-Leitlinienregister NEU erschienen oder AKTUALISIERT wurden.
Bereits bekannt (nicht nochmal liefern): ${[...knownLL].join(", ") || "keine"}.

Nutze die Websuche. Liefere nur Leitlinien, die du in den Suchergebnissen tatsächlich gesehen hast, mit echter Registernummer (Format NNN-NNN).
Antworte am Ende nur mit einem JSON-Array (leer, wenn nichts Neues):
[{"registernummer":"187-051","titel":"S2e-Leitlinie …","klasse":"S1|S2k|S2e|S3","stand":"JJJJ-MM",
  "status":"Neu"|"Aktualisiert",
  "quelle":"AWMF NNN-NNN · federführende Fachgesellschaft",
  "kurz":"2–3 Sätze: Worum geht es, was ist neu/zentral",
  "praxis":"1 Satz: Was ändert sich für die Praxis (nur wenn in Quellen erkennbar, sonst 'Details in der Leitlinie')",
  "bereich":["trauma"|"alter"|"endo"|"fuss"|"knie"|"schulter"|"ws"|"kinder"|"infekt"]}]`;
  const arr = await llm(prompt, { search: true, open: "[" });
  return (Array.isArray(arr) ? arr : []).filter(x =>
    x && /^\d{3}-\d{3}[A-Z]?$/.test(x.registernummer || "") && x.titel && /^\d{4}-\d{2}$/.test(x.stand || "")
  );
}

// ---------- AWMF-Register direkt (ohne KI) ----------
// Register-Präfix = Fachgesellschaft: 187 DGOU, 012 DGU, 033 DGOOC (weitere hier ergänzen)
const AWMF_SOCIETIES = (process.env.OURADAR_AWMF || "187,012,033").split(",").map(x => x.trim()).filter(Boolean);
const AWMF_BEREICH = { "187": [], "012": ["trauma"], "033": ["endo"] };
const URO_THEMA = [["alter",/alterstrauma|geriatr|osteoporo|hüftgelenknah|proximale[nr]? femur|sturz/i],
  ["endo",/endoprothe|arthrose|gelenkersatz|totalendo/i],["fuss",/fuß|sprunggelenk|achilles|hallux|kalkaneus|calcaneus/i],
  ["knie",/knie|kreuzband|menisk|patella/i],["schulter",/schulter|rotatoren|ellenbogen|humerus|klavikula|clavicula|\bhand|radius/i],
  ["ws",/wirbelsäule|rücken|kreuzschmerz|skoliose|bandscheibe|spinal|zervikal/i],["kinder",/kind|pädiatr|jugend|adoleszent|säugling/i],
  ["infekt",/infekt|osteomyelitis|osteitis/i],["trauma",/fraktur|verletz|trauma|amputation|nervenverletz/i]];
const uroBereich = t => URO_THEMA.filter(([, re]) => re.test(t)).map(([k]) => k);
const AWMF_FILTER = null;
const parseDe = d => { const m = String(d).match(/(\d{2})\.(\d{2})\.(\d{4})/); return m ? `${m[3]}-${m[2]}-${m[1]}` : ""; };

export function parseAwmfList(html, soc) {
  // HTML in Text umwandeln und Einträge der Form "187-051 … Titel … S2e … Stand: 01.01.2026 … Gültig bis: 31.12.2030" suchen
  const text = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, "\n").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .split("\n").map(l => l.trim()).filter(Boolean);
  const out = new Map();
  const reNr = /^(\d{3}-\d{3}[A-Z]{0,2}|nvl-\d{3})$/i;
  for (let i = 0; i < text.length; i++) {
    const m = text[i].match(reNr);
    if (!m) continue;
    const nr = m[1];
    let titel = "", klasse = "", stand = "", bis = "";
    for (let j = i + 1; j < Math.min(i + 14, text.length); j++) {
      const t = text[j];
      if (reNr.test(t)) break;
      if (!klasse && /^S(1|2k|2e|3)$/i.test(t)) { klasse = t; continue; }
      if (/^Stand:?$/i.test(t) && text[j + 1]) { stand = parseDe(text[j + 1]); continue; }
      if (/^Stand:/i.test(t)) { stand = parseDe(t); continue; }
      if (/^G(ü|u)ltig bis:?$/i.test(t) && text[j + 1]) { bis = parseDe(text[j + 1]); continue; }
      if (/^G(ü|u)ltig bis:/i.test(t)) { bis = parseDe(t); continue; }
      if (!titel && t.length > 2 && !/^\d{2}\.\d{2}\.\d{4}$/.test(t) && !/^(Register-Nummer|Titel der Leitlinie|Klasse|Visitenkarte)/i.test(t)) titel = t;
    }
    if (titel && stand && !out.has(nr)) out.set(nr, { nr, titel, klasse, stand, bis });
  }
  return [...out.values()];
}

// Register-Seite wird erst im Browser aufgebaut -> mit unsichtbarem Browser (Playwright) lesen, sonst Rohseite
let _awmfBrowser = null;
async function awmfPage(url) {
  try {
    const { chromium } = await import("playwright");
    if (!_awmfBrowser) _awmfBrowser = await chromium.launch();
    const page = await _awmfBrowser.newPage({ locale: "de-DE" });
    try {
      await page.goto(url, { waitUntil: "networkidle", timeout: 60000 });
      await page.waitForFunction(() => /\b\d{3}-\d{3}/.test(document.body.innerText), null, { timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(2000);
      return await page.evaluate(() => document.body.innerText);
    } finally { await page.close(); }
  } catch (e) {
    log("AWMF ohne Browser:", String(e.message || e).slice(0, 120));
    return await getText(url);
  }
}
async function awmfBrowserClose() { try { if (_awmfBrowser) await _awmfBrowser.close(); } catch (e) {} _awmfBrowser = null; }
function awmfBereich(titel, socs) {
  const kw = uroBereich(titel);
  if (kw.length) return kw;
  return [...new Set(socs.flatMap(s => AWMF_BEREICH[s] || []))];
}

async function awmfRegister(feed, known, blocked) {
  const prev = feed.awmfStand || {};          // Registernummer -> zuletzt gesehener Stand
  // Das AWMF-Register blockiert automatische Abrufe (Bot-Schutz) -> nur noch auf ausdrücklichen Wunsch
  if (process.env.OURADAR_AWMF_REGISTER !== "an") { log("AWMF-Register: automatischer Abruf aus (Register blockiert Bots)"); return { added: [], awmfStand: prev, backfillDone: false }; }
  const firstRun = !feed.awmfStand;
  // Einmaliges Nachladen: alle gültigen Leitlinien mit Stand aus den letzten 5 Jahren übernehmen (ohne KI)
  const backfill = !feed.awmfBackfill5;
  const cutoff5 = new Date(Date.now() - 5 * 365 * 864e5).toISOString().slice(0, 10);
  const cutoff = new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10);
  let socOk = 0;
  const next = { ...prev };
  const added = [];
  const gefunden = new Map();                 // Registernummer -> { l, socs } (federführend oder beteiligt)
  for (const soc of AWMF_SOCIETIES) {
    const url = `https://register.awmf.org/de/leitlinien/aktuelle-leitlinien/fachgesellschaft/${soc}`;
    let list = [];
    try {
      const text = await awmfPage(url);
      list = parseAwmfList(text, soc);
      log(`AWMF ${soc}: ${list.length} Leitlinien gelesen`);
      if (list.length) socOk++;
      else log("AWMF-Seite ohne erkennbare Liste. Anfang der Seite:", text.replace(/\s+/g, " ").slice(0, 400));
    } catch (e) { log("AWMF", soc, "nicht erreichbar:", e.message); continue; }
    for (const l of list) {
      // Physio: Stichwortfilter. Sonst: eigene Leitlinien immer, beteiligte nur bei passendem Thema (Innere: alle)
      const passt = AWMF_FILTER ? AWMF_FILTER.test(l.titel)
        : (URO_THEMA.length === 0 || l.nr.startsWith(soc + "-") || uroBereich(l.titel).length > 0);
      if (!passt) continue;
      const x = gefunden.get(l.nr);
      if (x) x.socs.push(soc); else gefunden.set(l.nr, { l, socs: [soc] });
    }
    await sleep(800);
  }
  await awmfBrowserClose();
  const fmt = d => d ? d.split("-").reverse().join(".") : "";
  for (const { l, socs } of gefunden.values()) {
    const changed = prev[l.nr] !== l.stand;
    next[l.nr] = l.stand;
    const nachladen = backfill && l.stand >= cutoff5;
    if (!changed && !nachladen) continue;
    if (firstRun && l.stand < cutoff && !nachladen) continue;   // beim ersten Lauf nur Leitlinien der letzten 12 Monate
    const id = `awmf-${l.nr}-${l.stand.slice(0, 7)}`;
    if (known.has(id) || blocked.has(id)) continue;
    const neu = !prev[l.nr] && !firstRun;
    const echtNeu = changed && !firstRun;   // nur dann ist „Neu“/„Aktualisiert“ belegt, sonst nur der Stand
    added.push({
      id, typ: "leitlinie", status: `${echtNeu ? (neu ? "Neu" : "Aktualisiert") : "Stand"} · ${l.klasse || "AWMF"}`, datum: l.stand.slice(0, 7),
      bereich: awmfBereich(l.titel, socs), titel: (l.klasse ? l.klasse + "-Leitlinie " : "") + l.titel,
      quelle: `AWMF-Register ${l.nr}`,
      kurz: `Im AWMF-Leitlinienregister ${echtNeu ? (neu ? "neu veröffentlicht" : "mit neuem Stand") : "mit Stand vom"}: ${fmt(l.stand)}${l.bis ? ", gültig bis " + fmt(l.bis) : ""}. Die Inhalte stehen in der Leitlinie selbst (Link).`,
      praxis: "", link: `https://register.awmf.org/de/leitlinien/detail/${l.nr}`, ki: false, quelleTyp: "awmf-register"
    });
  }
  log(`AWMF: ${gefunden.size} passende Leitlinien auf ${socOk}/${AWMF_SOCIETIES.length} Seiten`);
  return { added, awmfStand: next, backfillDone: backfill && socOk === AWMF_SOCIETIES.length };
}

// ---------- Wochenrückblick „Deine Woche in 100 Sekunden“ (1x pro Woche, nur aus bereits geprüften Kurzfassungen) ----------
const WOCHE_FACH = "Orthopädie und Unfallchirurgie";
const evRang = st => /Meta-Analyse/.test(st) ? 3 : /RCT|Leitlinie|Syst\. Review/.test(st) ? 2 : 1;
function kalenderwoche(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())), wd = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - wd);
  return Math.ceil(((t - new Date(Date.UTC(t.getUTCFullYear(), 0, 1))) / 864e5 + 1) / 7);
}
async function wochenRueckblick(items, feed) {
  const alt = feed.woche || null;
  if (!API_KEY) return alt;
  if (alt && Date.now() - Date.parse(alt.erstellt) < 6.5 * 864e5 && process.env.OURADAR_WOCHE !== "jetzt") return alt;
  const seit = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
  const monat = new Date(Date.now() - 12 * 864e5).toISOString().slice(0, 7);
  let kand = items.filter(i => i.kurz && i.ki && (i.typ === "studie" || i.typ === "leitlinie") && !/^awmf/.test(i.quelleTyp || ""));
  const mitDatum = kand.filter(i => i.neuAm);
  kand = mitDatum.length >= 5 ? mitDatum.filter(i => i.neuAm >= seit) : kand.filter(i => (i.datum || "") >= monat);
  kand = kand.map(i => ({ i, r: evRang(i.status || "") + (i.praxis ? 1 : 0) })).sort((a, b) => b.r - a.r).slice(0, 10).map(x => x.i);
  if (kand.length < 3) { log("Wochenrückblick: zu wenige Einträge"); return alt; }
  const quelle = i => [i.kurz, i.praxis ? "Fazit der Autoren: " + i.praxis : ""].filter(Boolean).join("\n");
  const liste = kand.map(i => `id=${i.id} · ${i.status}\nTitel: ${i.titel}\n${quelle(i)}`).join("\n\n");
  const prompt = `Du erstellst für Ärztinnen und Ärzte (${WOCHE_FACH}) einen Wochenrückblick zum Anhören, insgesamt etwa 100 Sekunden.
REGELN:
1. Verwende NUR Inhalte aus den Texten unten. Nichts ergänzen, nichts verstärken, keine eigenen Empfehlungen. Unsicherheiten und Einschränkungen der Autoren beibehalten.
2. Zahlen nur genau so wie im Text, sonst weglassen.
2b. Formuliere nie sicherer als der Text: "nicht signifikant", "möglicherweise", "begrenzte Evidenz" usw. müssen erhalten bleiben.
3. Wähle die 4 bis 5 praxisrelevantesten Einträge, höhere Evidenz bevorzugt. Gehören zwei thematisch zusammen, gib beiden dasselbe "thema" und stelle sie hintereinander.
Für jeden gewählten Eintrag:
- "schlagzeile": höchstens 60 Zeichen, sachlich
- "kern": 1 bis 2 kurze Sätze mit der Hauptaussage
- "say": Sprechtext mit höchstens 45 Wörtern; beginnt mit "Erstens:", "Zweitens:" usw., bei einem zusammengehörigen zweiten Eintrag mit "Passend dazu:"

Einträge:
${liste}

Antworte nur mit JSON: {"items":[{"id":"…","thema":"","schlagzeile":"…","kern":"…","say":"…"}]}`;
  const pruefe = async wahl => {
    const pruef = `Du bist ein sorgfältiger Faktenprüfer. Für jeden Eintrag gibt es einen geprüften QUELLTEXT und eine Kurzfassung daraus ("kern" und "say").
Kürzen und Weglassen von Details ist ausdrücklich erlaubt, ebenso Einleitungswörter wie "Erstens" oder "Passend dazu".
Ein Eintrag ist NICHT ok, wenn er:
- eine Zahl oder Tatsache enthält, die nicht im Quelltext steht oder ihm widerspricht,
- eine Aussage sicherer oder stärker formuliert als der Quelltext (z. B. "senkt" statt "könnte senken", "wirksam" obwohl "nicht signifikant"),
- eine eigene Empfehlung enthält, die nicht im Quelltext steht.
Antworte nur mit JSON: {"ok": [true oder false je Eintrag], "grund": ["kurzer Grund bei false, sonst leer"]}

${wahl.map((x, n) => { const i = kand.find(k => k.id === x.id); return `EINTRAG ${n + 1}\nQUELLTEXT:\n${quelle(i)}\nkern: ${x.kern}\nsay: ${x.say}`; }).join("\n\n")}`;
    const p = await llm(pruef);
    const ok = Array.isArray(p.ok) ? p.ok : [];
    if (ok.length !== wahl.length) throw new Error("Prüfung unvollständig");
    const gr = Array.isArray(p.grund) ? p.grund : [];
    return { gut: wahl.filter((x, n) => ok[n] === true), schlecht: wahl.map((x, n) => ok[n] === true ? null : `${x.schlagzeile}: ${gr[n] || "nicht gedeckt"}`).filter(Boolean) };
  };
  try {
    let wahl = [], hinweis = "", verworfen = 0;
    for (let versuch = 1; versuch <= 2; versuch++) {
      const r = await llm(prompt + hinweis);
      const roh = (Array.isArray(r.items) ? r.items : []).filter(x => x && kand.some(i => i.id === x.id) && x.schlagzeile && x.kern && x.say).slice(0, 6);
      if (roh.length < 3) { log("Wochenrückblick: KI-Antwort unbrauchbar"); continue; }
      const p = await pruefe(roh);
      verworfen = p.schlecht.length;
      if (verworfen) log(`Wochenrückblick Versuch ${versuch}: verworfen –`, p.schlecht.join(" | ").slice(0, 600));
      wahl = p.gut;
      if (wahl.length >= 3) break;
      hinweis = `\n\nWICHTIG – beim ersten Versuch wurde Folgendes beanstandet, vermeide das:\n${p.schlecht.map(x => "- " + x).join("\n")}`;
    }
    if (wahl.length < 3) { log("Wochenrückblick: nach Prüfung zu wenige Einträge"); return alt; }
    const zahl = ["Erstens", "Zweitens", "Drittens", "Viertens", "Fünftens", "Sechstens"];
    let k = 0;   // Nummerierung nach dem Verwerfen neu setzen
    wahl.forEach((x, n) => {
      const vor = wahl[n - 1];
      if (/^Passend dazu/i.test(x.say) && vor && x.thema && vor.thema === x.thema) return;
      x.say = String(x.say).replace(/^(Erstens|Zweitens|Drittens|Viertens|Fünftens|Sechstens|Passend dazu)\s*:\s*/i, "");
      x.say = zahl[k++] + ": " + x.say;
    });
    const heute = new Date();
    log(`Wochenrückblick erstellt: ${wahl.length} Einträge (${verworfen} bei der Prüfung verworfen)`);
    return {
      erstellt: heute.toISOString(), kw: kalenderwoche(heute),
      intro: `Deine Woche in ${WOCHE_FACH}. In 100 Sekunden.`,
      outro: "Das war deine Woche. Alle Studien findest du mit Link in der App.",
      items: wahl.map(x => ({ id: x.id, thema: String(x.thema || ""), schlagzeile: String(x.schlagzeile), kern: String(x.kern), say: String(x.say) }))
    };
  } catch (e) { log("Wochenrückblick fehlgeschlagen:", e.message); return alt; }
}

// ---------- Zweite Prüfung für die KI-Einordnung „Was ändert sich für die Praxis?“ ----------
async function pruefeAenderung(satz, a) {
  const prompt = `Du bist ein strenger medizinischer Prüfer. Der deutsche Satz unten soll aus dem Abstract ableiten, was sich für die Praxis ändert.
Er ist nur dann "ok", wenn ALLES zutrifft:
1. Jede Zahl und jede Tatsache im Satz steht im Abstract.
2. Er ist nicht stärker, sicherer oder allgemeiner formuliert als die Schlussfolgerung der Autoren.
3. Er empfiehlt nichts, was die Autoren nicht selbst nahelegen.
4. Er lässt keine Einschränkung der Autoren weg, die die Aussage abschwächt.
Im Zweifel: nicht ok.

Abstract:
Titel: ${a.title}
${a.abstract}

Satz: ${satz}

Antworte nur mit JSON: {"ok": true oder false}`;
  const r = await llm(prompt);
  return !!(r && r.ok === true);
}

// ---------- Gegenprüfung: steht jeder Satz wirklich so im Abstract? ----------
export async function verifySentences(saetze, a) {
  if (!saetze.length) return [];
  const liste = saetze.map((t, i) => `${i + 1}. ${t}`).join("\n");
  const prompt = `Du bist ein strenger Faktenprüfer. Prüfe jeden nummerierten deutschen Satz gegen das englische Abstract.
Ein Satz ist nur dann "belegt", wenn JEDE Aussage darin (Zahlen, Richtung eines Effekts, Signifikanz, Studiendesign, Patientengruppe, Schlussfolgerung) eindeutig im Abstract steht. Sinngemäße Übersetzung ist erlaubt. Alles, was ergänzt, verallgemeinert, verstärkt, abgeschwächt oder selbst gefolgert ist, ist NICHT belegt. Im Zweifel: nicht belegt.

Abstract:
Titel: ${a.title}
${a.abstract}

Sätze:
${liste}

Antworte nur mit JSON: {"belegt": [true oder false für jeden Satz, in derselben Reihenfolge]}`;
  const r = await llm(prompt);
  const b = Array.isArray(r.belegt) ? r.belegt : [];
  if (b.length !== saetze.length) throw new Error("Gegenprüfung: falsche Anzahl");
  return b.map(x => x === true);
}

// ---------- Zusammenfassung anwenden (mit satzweiser Prüfung) ----------
// Prüft einen Entwurf vollständig. Ein Abschnitt gilt nur, wenn JEDER Satz belegt ist – sonst fliegt der ganze Abschnitt.
async function pruefeEntwurf(s, a, diag) {
  const src = a.title + "\n" + a.abstract;
  const kurzSaetze = [s.worum, s.ergebnis].flatMap(t => splitSaetze(t || ""));
  const fazitSaetze = splitSaetze(s.fazit || s.praxis || "");
  const schlecht = [];
  const regel = t => { const g = checkAgainstSource(t, src); if (g) { schlecht.push(`${t} (${g})`); zaehle(diag, g.split(":")[0]); } return !g; };
  let kurzOk = kurzSaetze.length > 0 && kurzSaetze.map(regel).every(Boolean);
  let fazitOk = fazitSaetze.length > 0 && fazitSaetze.map(regel).every(Boolean);
  const kurz = kurzSaetze.join(" "), fazit = fazitSaetze.join(" ");
  if (kurz.length > 900) { kurzOk = false; zaehle(diag, "zu lang"); }
  const alle = [...kurzSaetze, ...fazitSaetze];
  if (alle.length && (kurzOk || fazitOk)) {
    let ok;
    try { ok = await verifySentences(alle, a); }
    catch (e) { log("Gegenprüfung fehlgeschlagen", a.pmid, e.message); zaehle(diag, "Gegenprüfung nicht möglich"); return { kurz, fazit, kurzOk: false, fazitOk: false, schlecht, fehler: true }; }
    alle.forEach((t, i) => { if (!ok[i]) { schlecht.push(t); zaehle(diag, "Gegenprüfung: nicht belegt"); } });
    if (kurzSaetze.some((t, i) => !ok[i])) kurzOk = false;
    if (fazitSaetze.some((t, i) => !ok[kurzSaetze.length + i])) fazitOk = false;
  }
  return { kurz, fazit, kurzOk, fazitOk, schlecht };
}
const zaehle = (diag, k) => { diag.gruende[k] = (diag.gruende[k] || 0) + 1; };

// ---------- Zusammenfassung anwenden (Goldene Regel: nichts dazuerfinden) ----------
let apiFehlerInFolge = 0;   // Notbremse: bei dauerhaften API-Fehlern nicht stundenlang weiterprobieren
async function applySummary(a, base, diag) {
  if (apiFehlerInFolge >= 5) { zaehle(diag, "übersprungen (KI-Dienst gestört)"); return "fehler"; }
  diag.versucht++;
  try {
    const s1 = await summarizeStudy(a);
    if (s1.relevant === false) { log("nicht relevant:", a.pmid); diag.irrelevant++; return "irrelevant"; }
    let s = s1, r = await pruefeEntwurf(s1, a, diag);
    if (!(r.kurzOk && r.fazitOk) && !r.fehler) {
      // zweiter Versuch mit Rückmeldung, welche Sätze nicht belegt waren
      diag.zweiterVersuch = (diag.zweiterVersuch || 0) + 1;
      const s2 = await summarizeStudy(a, r.schlecht.slice(0, 8));
      const r2 = await pruefeEntwurf(s2, a, diag);
      if (r2.kurzOk || (!r.kurzOk && r2.fazitOk)) { s = s2; r = r2; }
    }
    apiFehlerInFolge = 0;
    if (r.fehler) return "fehler";   // Prüfung nicht möglich: nichts ändern, nächster Lauf versucht es erneut
    const src = a.title + "\n" + a.abstract;
    const pTitel = checkAgainstSource(s.titel, src);
    let kurz = "", praxis = "", typ = "";
    if (r.kurzOk) { kurz = r.kurz; praxis = r.fazitOk ? r.fazit : ""; typ = "voll"; }
    else if (r.fazitOk) { kurz = "Fazit der Autoren: " + r.fazit; typ = "fazit"; diag.nurFazit = (diag.nurFazit || 0) + 1; }
    if (kurz) diag.kurzOk++;
    else {
      zaehle(diag, "nichts eindeutig belegt – nur Titel");
      if (diag.beispiele.length < 8) diag.beispiele.push({ pmid: a.pmid, nichtBelegt: r.schlecht.slice(0, 3) });
    }
    Object.assign(base, {
      titel: (!pTitel && s.titel) ? s.titel : a.title, originaltitel: a.title,
      kurz, praxis,
      bereich: cleanBereich(s.bereich).length ? cleanBereich(s.bereich) : (base.bereich || a.bereich),
      ki: !!(kurz || (!pTitel && s.titel)),
      pruefung: 2
    });
    if (praxis) base.praxisLabel = "Fazit der Autoren (laut Abstract)"; else delete base.praxisLabel;
    // zusätzlich: KI-Einordnung „Was ändert sich?“ – nur wenn eine zweite Prüfung sie gegen das Abstract bestätigt
    delete base.aenderung;
    const aend = String(s.aenderung || "").trim();
    if (kurz && aend.length > 15) {
      try { if (await pruefeAenderung(aend, a)) { base.aenderung = aend; diag.aenderungOk = (diag.aenderungOk || 0) + 1; } else zaehle(diag, "Einordnung verworfen"); }
      catch (e) { zaehle(diag, "Einordnung nicht prüfbar"); }
    }
    if (typ === "fazit") base.kurzTyp = "fazit"; else delete base.kurzTyp;
    return kurz ? "ok" : "nurTitel";
  } catch (e) {
    apiFehlerInFolge++;
    log("Zusammenfassung fehlgeschlagen", a.pmid, e.message);
    zaehle(diag, "Fehler: " + String(e.message).slice(0, 60));
    return "fehler";
  }
}

async function pubmedFetch(pmids) {
  if (!pmids.length) return [];
  const xml = await getText(`${EUTILS}efetch.fcgi?db=pubmed&retmode=xml&tool=ouradar&id=${pmids.join(",")}`);
  return parsePubmedXml(xml);
}

// ---------- Hauptablauf ----------
const cleanBereich = b => (Array.isArray(b) ? b : []).filter(k => BEREICH_KEYS.includes(k));

export async function main() {
  const feed = await readJson(FEED_FILE, { items: [] });
  const blocked = new Set((await readJson(BLOCK_FILE, { ids: [] })).ids || []);
  let items = (feed.items || []).filter(i => !blocked.has(i.id));
  // Goldene Regel: Hand-Einträge ohne Abstract-Grundlage verlieren ihre Texte; Studien werden über PubMed neu zusammengefasst
  const KURATIERT_PMID = { epcat3: "42437501", duality: "42392114", "prp-acl": "42319381", "phf-reha": "41407030", metahip: "41989305", tobra: "41984450", crafft: "41965242", superfin: "41534905", allinside: "40762570" };
  const vorhandene = new Set(items.map(i => i.id));
  items = items.flatMap(i => {
    if (i.quelleTyp !== "kuratiert") return [i];
    const pm = KURATIERT_PMID[i.id];
    if (pm) {
      if (vorhandene.has("pm" + pm)) return [];
      return [{ id: "pm" + pm, typ: "studie", status: "Studie", datum: i.datum, bereich: i.bereich, titel: i.titel, quelle: i.quelle,
                kurz: "", praxis: "", link: `https://pubmed.ncbi.nlm.nih.gov/${pm}/`, ki: false, quelleTyp: "pubmed", pruefung: 0 }];
    }
    const { praxisLabel, ...rest } = i;
    return [{ ...rest, kurz: "", praxis: "", ki: false }];   // Leitlinien: nur Titel, Quelle und Link
  });
  // Einträge mit Datum in der Zukunft (vordatierte Zeitschriftenhefte) auf den aktuellen Monat setzen
  const heute = new Date().toISOString().slice(0, 7);
  for (const i of items) if ((i.datum || "") > heute) i.datum = heute;
  const known = new Set(items.map(i => i.id));
  const added = [];

  LOCAL_OK = await localHealth();
  log("KI:", API_KEY ? "Claude" : LOCAL_OK ? "freies Modell (lokal)" : GEMINI_KEY ? "Gemini" : "keine – nur Titel/Links");

  // 1) zuerst (schnell, ohne KI): AWMF-Register direkt (täglich, ohne KI)
  let awmfStand = feed.awmfStand || null;
  let awmfBackfill5 = !!feed.awmfBackfill5;
  try {
    const r = await awmfRegister(feed, known, blocked);
    added.push(...r.added);
    if (Object.keys(r.awmfStand).length) awmfStand = r.awmfStand;
    if (r.backfillDone) { awmfBackfill5 = true; log("AWMF: Leitlinien der letzten 5 Jahre nachgeladen"); }
    log(r.added.length, "neue/aktualisierte AWMF-Leitlinien");
  } catch (e) { log("AWMF-Register übersprungen:", e.message); }

  // 2) PubMed
  log("PubMed-Suche …");
  let studies = [];
  try { studies = await pubmedNew(known); } catch (e) { log("PubMed übersprungen:", e.message); }
  log(studies.length, "neue Publikationen gefunden");
  let aiCount = 0;
  const diag = { lauf: new Date().toISOString(), ki: API_KEY ? "Claude" : LOCAL_OK ? "freies Modell" : GEMINI_KEY ? "Gemini" : "keine", versucht: 0, kurzOk: 0, irrelevant: 0, nachgeholt: 0, gruende: {}, beispiele: [] };
  for (const a of studies) {
    const id = "pm" + a.pmid;
    if (blocked.has(id)) continue;
    if (PROTOKOLL.test(a.title)) { log("Protokoll ohne Ergebnisse übersprungen:", a.pmid); blocked.add(id); diag.protokolle = (diag.protokolle || 0) + 1; continue; }
    const base = {
      id, typ: a.isLL ? "leitlinie" : "studie", status: `${a.st} · ${a.journal}`, datum: a.datum,
      bereich: a.bereich, titel: a.title,
      quelle: `${a.first ? a.first + " et al., " : ""}${a.journal} ${a.y} · PMID ${a.pmid}`,
      kurz: "", praxis: "", link: `https://pubmed.ncbi.nlm.nih.gov/${a.pmid}/`, ki: false, quelleTyp: "pubmed"
    };
    const wantAI = HAS_AI() && a.abstract && SUMMARY_TYPES.test(a.st);
    if (wantAI && (minutes() > BUDGET_MIN || (!API_KEY && LOCAL_OK && aiCount >= MAX_AI_LOCAL))) {
      log("Zeit-/Mengenbudget erreicht – Rest folgt im nächsten Lauf:", a.pmid);
      continue;   // nicht speichern, damit die Studie beim nächsten Lauf zusammengefasst wird
    }
    if (wantAI) {
      aiCount++;
      const r = await applySummary(a, base, diag);
      if (r === "irrelevant") { blocked.add(id); continue; }
      log(`KI ${aiCount} fertig nach ${minutes().toFixed(1)} min`);
    }
    added.push(base);
  }

  // 2a) Nachholen: ältere Einträge, die bisher nur einen Titel haben, erneut zusammenfassen
  // alle PubMed-Einträge, die noch nicht nach den strengen Regeln (Version 2) geprüft wurden – auch solche mit alter Kurzfassung
  // bereits aufgenommene Protokolle/Analysepläne entfernen
  for (const i of items) if (PROTOKOLL.test(i.originaltitel || i.titel || "")) { blocked.add(i.id); diag.protokolle = (diag.protokolle || 0) + 1; }
  items = items.filter(i => !blocked.has(i.id));
  const offen = items.filter(i => i.quelleTyp === "pubmed" && /^pm\d+$/.test(i.id) && (i.pruefung || 0) < 2 && (i.nachholVersuche || 0) < 3);
  const frei = (!API_KEY && LOCAL_OK) ? Math.max(0, MAX_AI_LOCAL - aiCount) : (API_KEY ? 150 : 0);
  if (HAS_AI() && frei > 0 && offen.length && minutes() < BUDGET_MIN) {
    const batch = offen.slice(0, frei);
    log(`Nachholen: ${batch.length} von ${offen.length} Einträgen ohne Kurzfassung`);
    let arts = [];
    try { arts = await pubmedFetch(batch.map(i => i.id.slice(2))); } catch (e) { log("Nachholen: PubMed nicht erreichbar", e.message); }
    for (const a of arts) {
      if (minutes() > BUDGET_MIN) break;
      const it = items.find(i => i.id === "pm" + a.pmid);
      if (!it) continue;
      if (!a.abstract) { Object.assign(it, { kurz: "", praxis: "", ki: false, pruefung: 2 }); delete it.praxisLabel; zaehle(diag, "kein Abstract – nur Titel"); continue; }
      it.nachholVersuche = (it.nachholVersuche || 0) + 1;
      aiCount++;
      const r = await applySummary(a, it, diag);
      if (r === "irrelevant") { blocked.add(it.id); continue; }
      if (r === "ok" || r === "nurTitel") { if (r === "ok") diag.nachgeholt++; delete it.nachholVersuche; }
      log(`Nachholen ${aiCount} fertig nach ${minutes().toFixed(1)} min`);
    }
  }
  // Goldene Regel: Texte, die (noch) nicht nach den strengen Regeln geprüft sind, werden nicht angezeigt
  for (const i of items) if (i.quelleTyp === "pubmed" && (i.pruefung || 0) < 2 && (i.kurz || i.praxis)) {
    i.kurz = ""; i.praxis = ""; delete i.praxisLabel; diag.ausgeblendet = (diag.ausgeblendet || 0) + 1;
  }
  log(`Prüfung: ${diag.kurzOk}/${diag.versucht} mit Kurzfassung`, JSON.stringify(diag.gruende));

  // 2b) AWMF per KI-Websuche (wöchentlich, nur mit Claude-Schlüssel)
  const lastAwmf = feed.lastAwmfCheck ? Date.parse(feed.lastAwmfCheck) : 0;
  let lastAwmfCheck = feed.lastAwmfCheck || null;
  if (API_KEY && process.env.OURADAR_AWMF_SUCHE === "an" && Date.now() - lastAwmf > (AWMF_EVERY_DAYS - 0.5) * 864e5) {
    log("AWMF-Suche …");
    try {
      const knownLL = new Set(items.filter(i => i.quelleTyp === "awmf").map(i => i.id.replace(/^awmf-/, "")));
      const lls = await awmfNew(knownLL);
      for (const l of lls) {
        const id = `awmf-${l.registernummer}-${l.stand}`;
        if (known.has(id) || blocked.has(id)) continue;
        added.push({
          id, typ: "leitlinie", status: `${l.status || "Neu"} · ${l.klasse || "AWMF"}`, datum: l.stand,
          bereich: cleanBereich(l.bereich), titel: l.titel, quelle: l.quelle || `AWMF ${l.registernummer}`,
          kurz: l.kurz || "", praxis: l.praxis || "",
          link: `https://register.awmf.org/de/leitlinien/detail/${l.registernummer}`, ki: true, quelleTyp: "awmf"
        });
      }
      log(lls.length, "AWMF-Treffer");
      lastAwmfCheck = new Date().toISOString();
    } catch (e) { log("AWMF übersprungen:", e.message); }
  }

  // ältere Einträge derselben AWMF-Leitlinie ausblenden, wenn ein neuer Stand dazukommt
  const awmfNeu = new Set(added.filter(a => a.quelleTyp === "awmf-register").map(a => a.id.replace(/-\d{4}-\d{2}$/, "")));
  const itemsOhneAlt = items.filter(i => !blocked.has(i.id)).filter(i => !(i.quelleTyp === "awmf-register" && awmfNeu.has(i.id.replace(/-\d{4}-\d{2}$/, ""))));
  const nachDatum = (a, b) => (b.datum || "").localeCompare(a.datum || "");
  const heuteIso = new Date().toISOString().slice(0, 10);
  added.forEach(a => { if (!a.neuAm) a.neuAm = heuteIso; });   // für den Wochenrückblick
  const alle = [...added, ...itemsOhneAlt];
  const awmfLL = alle.filter(i => i.quelleTyp === "awmf-register");   // AWMF-Leitlinien bleiben immer (für den Rückblick)
  const rest = alle.filter(i => i.quelleTyp !== "awmf-register").sort(nachDatum).slice(0, MAX_ITEMS);
  const all = [...awmfLL, ...rest].sort(nachDatum);
  const woche = await wochenRueckblick(all, feed);
  const out = {
    version: 1,
    generated: new Date().toISOString(),
    lastAwmfCheck,
    awmfStand,
    awmfBackfill5,
    diagnose: diag,
    woche,
    hinweis: "KI-erstellte Zusammenfassungen (ki: true) sind nicht ärztlich geprüft. Maßgeblich ist die verlinkte Originalquelle. Publikationsdaten: PubMed®/NLM.",
    items: all
  };
  await writeFile(FEED_FILE, JSON.stringify(out, null, 1) + "\n");
  await writeFile(BLOCK_FILE, JSON.stringify({ ids: [...blocked] }, null, 1) + "\n");
  log(`Fertig: ${added.length} neu, ${all.length} gesamt.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(e => { console.error(e); process.exit(1); });
}
