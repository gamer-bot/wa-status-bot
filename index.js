/**
 * Smarter WhatsApp status watcher using Baileys
 *
 * - Watches status@broadcast for a single target
 * - When a status from the target appears, extracts the question and options and picks A/B/C/D
 * - Analyzer uses keyword overlap, trigram fuzzy matching, digit matching, and a small facts map
 *
 * Keep the code minimal and dependency-free.
 */

const { default: makeWASocket, useMultiFileAuthState, fetchLatestBaileysVersion, DisconnectReason } = require("@adiwajshing/baileys");
const pino = require("pino");
const qrcode = require("qrcode-terminal");

const log = pino({ level: "info" });

// Target number in E.164 without "+" (example provided)
const TARGET_NUMBER = "2347079636512";
const TARGET_JID = `${TARGET_NUMBER}@s.whatsapp.net`;

const processedStatusIds = new Set();

async function start() {
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: [2, 2304, 10] }));
  log.info({ version }, "Baileys version");

  const { state, saveCreds } = await useMultiFileAuthState("auth_info");
  const sock = makeWASocket({
    version,
    logger: pino({ level: "info" }), // changed to info so we can see more debug logs
    printQRInTerminal: true,          // enable QR printing from Baileys
    auth: state
  });

  // Improved connection.update handler: print full update and lastDisconnect for debugging.
  sock.ev.on("connection.update", (update) => {
    // print full update so you can paste it here if it still fails
    console.log("connection.update:", JSON.stringify(update, null, 2));

    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      // show QR in terminal and a short message (qrcode-terminal shows a compact QR)
      qrcode.generate(qr, { small: true });
      log.info("Scan the QR above with your WhatsApp (multi-device).");
    }

    if (connection === "close") {
      // log the lastDisconnect object so we can see statusCode / error
      console.error("Connection closed. lastDisconnect:", JSON.stringify(lastDisconnect || {}, null, 2));

      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.loggedOut) {
        log.info("Logged out — delete auth files in ./auth_info and re-scan the QR before restarting.");
      } else {
        log.info("Connection closed for other reason, restarting in 2s...");
        // avoid tight restart loop
        setTimeout(() => start().catch(console.error), 2000);
      }
    } else if (connection === "open") {
      log.info("Connected. Ready.");
    }
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("messages.upsert", async (m) => {
    try {
      if (!m.messages) return;
      for (const msg of m.messages) {
        if (!msg.key || msg.key.remoteJid !== "status@broadcast") continue;
        const participant = msg.key.participant || null;
        if (!participant) continue;
        if (participant !== TARGET_JID) continue;
        if (msg.key.fromMe) continue;
        if (processedStatusIds.has(msg.key.id)) continue;

        const text = extractTextFromMessage(msg.message);
        if (!text) {
          log.info({ id: msg.key.id }, "No text in status; skipping.");
          processedStatusIds.add(msg.key.id);
          continue;
        }

        log.info({ from: participant, text }, "Detected target status");

        const { letter, confidence } = analyzeQuestionSmarter(text);
        // We still only send the letter (A/B/C/D). For low confidence you can adjust behavior here.
        await sock.sendMessage(TARGET_JID, { text: letter });
        log.info({ to: TARGET_JID, reply: letter, confidence }, "Sent reply");

        processedStatusIds.add(msg.key.id);
      }
    } catch (err) {
      console.error("Error handling messages.upsert:", err);
    }
  });
}

/* ---------- message/text helpers ---------- */

function extractTextFromMessage(message) {
  if (!message) return "";
  if (message.conversation) return message.conversation;
  if (message.extendedTextMessage && message.extendedTextMessage.text) return message.extendedTextMessage.text;
  if (message.imageMessage && message.imageMessage.caption) return message.imageMessage.caption;
  if (message.videoMessage && message.videoMessage.caption) return message.videoMessage.caption;
  if (message.documentMessage && message.documentMessage.caption) return message.documentMessage.caption;
  return "";
}

/* ---------- smarter analyzer ---------- */

function analyzeQuestionSmarter(statusText) {
  const raw = statusText.replace(/\r/g, "").trim();
  const lines = raw.split("\n").map(l => l.trim()).filter(Boolean);

  // Parse options in many common formats: "A) ...", "A. ...", "A - ...", "A)text"
  const optionRegex = /^\s*([A-Da-d])\s*[\)\.\-\:]\s*(.+)$/;
  const options = {};
  let optionLinesStart = -1;
  lines.forEach((line, idx) => {
    const m = line.match(optionRegex);
    if (m) {
      const letter = m[1].toUpperCase();
      options[letter] = m[2].trim();
      if (optionLinesStart === -1) optionLinesStart = idx;
    }
  });

  // Also accept lines like "A 2018" or "A)2018" handled by optionRegex already; handle alternatives:
  // If no optionRegex detected, try loose "^[A-D]\s+(.+)"
  if (Object.keys(options).length === 0) {
    lines.forEach((line, idx) => {
      const m = line.match(/^\s*([A-Da-d])\s+(.+)$/);
      if (m) {
        const letter = m[1].toUpperCase();
        options[letter] = m[2].trim();
        if (optionLinesStart === -1) optionLinesStart = idx;
      }
    });
  }

  // Extract question text = lines before first option; if none found, try the whole text
  let questionText = raw;
  if (optionLinesStart > -1) {
    questionText = lines.slice(0, optionLinesStart).join(" ");
  } else {
    // try to split on a common separator like "?" or "?" + options on same line
    const qSplit = raw.split(/\?|↵/);
    questionText = qSplit[0];
  }

  // If options still empty, try to detect inline options like "A)2018 B)2017 C)2013" on single line
  if (Object.keys(options).length === 0) {
    const inlineMatches = [...raw.matchAll(/([A-Da-d])\s*[\)\.\-:]\s*([^\s][^A-Da-d\)\.\-:]{1,50})/g)];
    for (const m of inlineMatches) {
      options[m[1].toUpperCase()] = m[2].trim();
    }
  }

  // If still no options, try to find letters in the text (e.g., "Answer: C")
  if (Object.keys(options).length === 0) {
    const singleLetter = raw.match(/\b([A-D])\b/i);
    if (singleLetter) {
      return { letter: singleLetter[1].toUpperCase(), confidence: 0.9 };
    }
  }

  // Build scoring for each option
  const qTokens = tokenize(questionText);
  const qTrigrams = trigrams(normalize(questionText));
  const questionDigits = (questionText.match(/\d{3,4}/g) || []);

  // Small facts map (extend as needed). Each fact has keywords and answerFragment.
  const facts = [
    { keywords: ["afcon", "nigeria", "win"], answerFragment: "2013" }, // example from screenshot
    { keywords: ["capital", "france"], answerFragment: "paris" },
    { keywords: ["largest planet", "largest", "planet"], answerFragment: "jupiter" },
    { keywords: ["first president", "usa", "united states"], answerFragment: "washington" }
    // add more domain facts here
  ];

  // Check facts
  const lowerRaw = raw.toLowerCase();
  let factMatchedLetter = null;
  for (const fact of facts) {
    const matches = fact.keywords.every(k => lowerRaw.includes(k));
    if (matches) {
      // find option containing fragment
      for (const [letter, val] of Object.entries(options)) {
        if (val.toLowerCase().includes(fact.answerFragment.toLowerCase())) {
          factMatchedLetter = letter;
          break;
        }
      }
      if (factMatchedLetter) break;
    }
  }
  if (factMatchedLetter) return { letter: factMatchedLetter, confidence: 0.98 };

  // If options exist, compute scores
  const scores = {};
  for (const [letter, val] of Object.entries(options)) {
    const optTokens = tokenize(val);
    const optTrigrams = trigrams(normalize(val));

    // token overlap: intersection / union
    const overlap = jaccard(qTokens, optTokens); // 0..1

    // trigram similarity
    const triSim = jaccard(qTrigrams, optTrigrams);

    // digit match
    let digitScore = 0;
    const valDigits = (val.match(/\d{3,4}/g) || []);
    if (valDigits.length && questionDigits.length) {
      for (const d of valDigits) {
        if (questionDigits.includes(d)) {
          digitScore = 1.0;
          break;
        }
      }
    } else if (valDigits.length && !questionDigits.length) {
      // if question has no digits but option is a year and question asks "what year", boost it
      if (/\byear\b/i.test(lowerRaw)) digitScore = 0.7;
    }

    // small heuristic: if option tokens appear in question (e.g., "nigeria" in option and question), boost
    const directContain = (optTokens.some(t => qTokens.includes(t))) ? 0.6 : 0;

    // combine with weights
    const score = (overlap * 0.35) + (triSim * 0.25) + (digitScore * 0.25) + (directContain * 0.15);
    scores[letter] = Math.max(0, score);
  }

  // pick best
  const entries = Object.entries(scores);
  if (entries.length === 0) {
    // fallback to A
    return { letter: "A", confidence: 0.2 };
  }
  entries.sort((a, b) => b[1] - a[1]);
  const [bestLetter, bestScore] = entries[0];
  // compute a confidence between 0..1 with monotonic mapping
  const confidence = Math.round(Math.min(1, bestScore) * 100) / 100;

  // if scores are very close, apply tie-breaker: prefer letter that appears earlier (A) for determinism
  if (entries.length > 1) {
    const secondScore = entries[1][1];
    if (Math.abs(bestScore - secondScore) < 0.05) {
      // tie or very close -> choose the earlier letter among tied ones
      const tied = entries.filter(e => Math.abs(e[1] - bestScore) < 0.05).map(e => e[0]).sort();
      return { letter: tied[0], confidence: Math.round(bestScore * 100) / 100 };
    }
  }

  // final fallback: if confidence extremely low, choose deterministic "A"
  if (confidence < 0.15) {
    const fallback = options["A"] ? "A" : Object.keys(options)[0];
    return { letter: fallback, confidence };
  }

  return { letter: bestLetter, confidence };
}

/* ---------- small NLP helpers ---------- */

function normalize(s) {
  return s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
}

const STOPWORDS = new Set([
  "the","is","in","at","which","on","a","an","what","when","did","do","does","of","and","to","for","with","that","this","by","from","last","year","who"
]);

function tokenize(s) {
  const n = normalize(s);
  if (!n) return [];
  return n.split(" ").filter(t => t && !STOPWORDS.has(t));
}

function trigrams(s) {
  // return set of trigrams from normalized string
  const n = s.replace(/\s+/g, " ");
  const padded = `  ${n}  `;
  const out = new Set();
  for (let i = 0; i < padded.length - 2; i++) {
    out.add(padded.slice(i, i + 3));
  }
  return out;
}

function jaccard(aSet, bSet) {
  // Accept arrays or sets
  const A = new Set(aSet);
  const B = new Set(bSet);
  if (A.size === 0 && B.size === 0) return 1;
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const v of A) if (B.has(v)) inter++;
  const uni = new Set([...A, ...B]).size;
  return uni === 0 ? 0 : inter / uni;
}

/* ---------- start ---------- */

start().catch(err => {
  console.error("Failed to start:", err);
  process.exit(1);
});
