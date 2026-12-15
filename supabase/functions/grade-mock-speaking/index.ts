// ============================================================================
// SUPABASE EDGE FUNCTION: grade-mock-speaking (LOW-MEMORY STREAMING EDITION)
// Tối ưu RAM & CPU tuyệt đối cho Supabase Free Tier (256MB RAM / 2s CPU):
// - Upload file ghi âm trực tiếp lên Gemini Files API (dạng binary, KHÔNG encode
//   Base64 hàng chục MB trong RAM và KHÔNG quét cắt từng byte toàn file).
// - Chấm TỪNG PART độc lập (part_num: 1 | 2 | 3) và lưu dần vào review_json,
//   tự động tổng hợp điểm & mức đạt ngay khi đủ các Part có audio.
// - Giữ trọn bộ quy tắc sư phạm VSTEP (bỏ đuôi -s/-es/-ed chia động từ, bắt kỹ
//   final sound gốc, tính theo dạng lỗi, làm tròn 0.25, khoá 6 tiếng phía server).
// ============================================================================

import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

const AUDIO_BUCKET = "mock-speaking-recordings";
const RELEASE_DELAY_HOURS = 8;
const MAX_SUBMISSIONS_PER_TEST_24H = 5;
const MAX_AUTO_RETRIES = 20;
const RETRY_COOLDOWN_MS = 90 * 1000;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8" }
  });
}

function normalizeStudentKey(name: string, classCode: string): string {
  const cleanName = String(name || "")
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  const cleanClass = String(classCode || "")
    .normalize("NFC")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
  return `${cleanName}__${cleanClass}`;
}

function toAsciiSlug(input: string, fallback = "student"): string {
  const slug = String(input || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return slug || fallback;
}

function pickAudioExtension(mimeType: string): string {
  const m = String(mimeType || "").toLowerCase();
  if (m.includes("mp4") || m.includes("m4a")) return "mp4";
  if (m.includes("ogg")) return "ogg";
  if (m.includes("wav")) return "wav";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  return "webm";
}

function resolveAudioMimeFromMeta(contentType: string | null, audioPath: string): string {
  const lowerType = String(contentType || "").toLowerCase().split(";")[0].trim();
  const lowerPath = String(audioPath || "").toLowerCase();
  if (lowerPath.endsWith(".wav") || lowerType.includes("wav")) return "audio/wav";
  if (lowerPath.endsWith(".mp4") || lowerPath.endsWith(".m4a") || lowerType.includes("mp4") || lowerType.includes("m4a")) {
    return "audio/mp4";
  }
  if (lowerPath.endsWith(".ogg") || lowerType.includes("ogg")) return "audio/ogg";
  if (lowerPath.endsWith(".mp3") || lowerType.includes("mpeg") || lowerType.includes("mp3")) return "audio/mp3";
  if (lowerPath.endsWith(".flac") || lowerType.includes("flac")) return "audio/flac";
  return "audio/webm";
}

function sniffAudioMimeFromMagicBytes(bytes: Uint8Array): string | null {
  if (!bytes || bytes.length < 4) return null;
  // EBML / WebM / Matroska: 1A 45 DF A3
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return "audio/webm";
  }
  // ISO BMFF / MP4 / M4A (Safari/iOS MediaRecorder thường xuất MP4 dù đặt đuôi .webm): "ftyp" ở byte 4..7
  if (
    bytes.length >= 8 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return "audio/mp4";
  }
  // Ogg / Ogg Opus: "OggS"
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    return "audio/ogg";
  }
  // WAV: "RIFF" ... "WAVE"
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    return "audio/wav";
  }
  // FLAC: "fLaC"
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
    return "audio/flac";
  }
  // MP3: "ID3" hoặc frame sync 0xFF 0xE0
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
    (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
  ) {
    return "audio/mp3";
  }
  return null;
}

function parseTotalSizeFromContentRange(contentRange: string | null): number | null {
  if (!contentRange) return null;
  const match = String(contentRange).match(/\/(\d+)\s*$/);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// ============================================================================
// SCORING & GUARDRAILS (BƯỚC 0.25, LỌC LỖI CẤM, KHỬ TRÙNG LẶP)
// ============================================================================
function roundQuarterStep(score: number): number {
  if (!Number.isFinite(score)) return 0;
  const clamped = Math.max(0, Math.min(10, score));
  return Math.round(clamped * 4) / 4;
}

function scoreToBandLabel(score: number): string {
  const r = roundQuarterStep(score);
  if (r >= 9.0) return "Đạt C1";
  if (r >= 8.75) return "Xấp xỉ C1";
  if (r >= 6.0) return "Đạt B2";
  if (r >= 5.75) return "Xấp xỉ B2";
  if (r >= 4.0) return "Đạt B1";
  if (r >= 3.75) return "Xấp xỉ B1";
  return "Chưa đạt B1";
}

function stripNumericScores(text: string): string {
  return String(text || "")
    .replace(/[·\-–—]?\s*\(?\s*\d+([.,]\d+)?\s*\/\s*10\s*\)?/gi, "")
    .replace(/\(\s*\d+([.,]\d+)?\s*(?:điểm|đ|pts?)\s*\)/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function normalizeLevelBandLabel(rawBand: string, rawAssess: string): string {
  const combined = `${rawBand || ""} ${rawAssess || ""}`.toLowerCase();
  if (/xấp xỉ\s*c1|gần\s*(đạt\s*)?(mức\s*)?c1|c1-/.test(combined)) return "Xấp xỉ C1";
  if (/đạt\s*(mức\s*)?c1|\bc1\b/.test(combined)) return "Đạt C1";
  if (/xấp xỉ\s*b2|gần\s*(đạt\s*)?(mức\s*)?b2|b1\+|b2-/.test(combined)) return "Xấp xỉ B2";
  if (/đạt\s*(mức\s*)?b2|\bb2\b/.test(combined)) return "Đạt B2";
  if (/chưa\s*đạt\s*(mức\s*)?b1|dưới\s*b1|\ba1\b|\ba2\b/.test(combined)) return "Chưa đạt B1";
  if (/xấp xỉ\s*b1|gần\s*(đạt\s*)?(mức\s*)?b1|b1-/.test(combined)) return "Xấp xỉ B1";
  if (/đạt\s*(mức\s*)?b1|\bb1\b/.test(combined)) return "Đạt B1";
  return "Xấp xỉ B1";
}

const PLURAL_DETERMINERS = new Set([
  "many", "two", "three", "four", "five", "some", "several", "few", "both",
  "these", "those", "all", "other", "different", "various", "lots", "lot"
]);

function isIgnoredVerbInflectionPronFix(word: string, issueVi: string): boolean {
  const wLower = String(word || "").trim().toLowerCase().replace(/[^a-z']/g, "");
  const issueLower = String(issueVi || "").toLowerCase();
  const mentionsVerbInflection =
    /(?:đuôi|âm cuối|phát âm thiếu|nuốt âm|quên)\s*(?:chữ\s*)?["']?-?(?:ed|es|s)["']?/.test(issueLower) &&
    /(?:chia động từ|động từ|quá khứ|ngôi thứ 3|chủ ngữ số ít|đuôi\s*["']?-?ed["']?|âm\s*["']?-?ed["']?)/.test(issueLower);
  if (mentionsVerbInflection) return true;
  if (
    wLower.endsWith("ed") &&
    /(?:đuôi\s*["']?-?ed["']?|thiếu\s*["']?-?ed["']?|âm\s*\/?[tdɪd]+\/?\s*cuối|chia\s*quá\s*khứ)/.test(issueLower)
  ) {
    return true;
  }
  return false;
}

function isIgnoredVerbInflectionFix(original: string, corrected: string, category: string, explanation: string): boolean {
  const expLower = String(explanation || "").toLowerCase();
  if (
    (expLower.includes("chia động từ") || expLower.includes("ngôi thứ 3") || expLower.includes("chủ ngữ số ít")) &&
    /(?:thêm|thiếu|quên|đuôi)\s*["']?-?(?:s|es|ed)["']?/.test(expLower)
  ) {
    return true;
  }
  if (!String(category || "").toLowerCase().includes("ngữ pháp")) return false;

  const cleanTokens = (s: string) =>
    s.toLowerCase().replace(/[^a-z0-9'\s]/g, " ").split(/\s+/).filter(Boolean);

  const origWords = cleanTokens(original);
  const corrWords = cleanTokens(corrected);
  if (origWords.length === 0 || origWords.length !== corrWords.length) return false;

  let diffIdx = -1;
  for (let i = 0; i < origWords.length; i++) {
    if (origWords[i] !== corrWords[i]) {
      if (diffIdx !== -1) return false;
      diffIdx = i;
    }
  }
  if (diffIdx === -1) return false;

  const wOrig = origWords[diffIdx];
  const wCorr = corrWords[diffIdx];
  const isAddingVerbS =
    wCorr === wOrig + "s" ||
    wCorr === wOrig + "es" ||
    (wOrig.endsWith("y") && wCorr === wOrig.slice(0, -1) + "ies");
  const isAddingVerbEd =
    wCorr === wOrig + "ed" ||
    wCorr === wOrig + "d" ||
    (wOrig.endsWith("y") && wCorr === wOrig.slice(0, -1) + "ied");

  if (isAddingVerbEd && /(?:phát âm|đuôi\s*["']?-?ed["']?|chia động từ)/.test(expLower)) return true;
  if (!isAddingVerbS) return false;

  const prevWord = diffIdx > 0 ? origWords[diffIdx - 1] : "";
  if (PLURAL_DETERMINERS.has(prevWord)) return false;

  const singularSubjects = new Set([
    "he", "she", "it", "this", "that", "which", "who", "everyone", "everybody",
    "someone", "somebody", "nobody", "nothing", "everything", "weather", "mother",
    "father", "mom", "dad", "friend", "brother", "sister", "teacher", "music", "travel", "travelling"
  ]);
  return singularSubjects.has(prevWord);
}

function escapeRawControlCharsInJsonStrings(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === "\\") {
        out += ch;
        escaped = true;
      } else if (ch === '"') {
        out += ch;
        inString = false;
      } else if (ch === "\n") {
        out += "\\n";
      } else if (ch === "\r") {
        out += "\\r";
      } else if (ch === "\t") {
        out += "\\t";
      } else {
        out += ch;
      }
    } else {
      out += ch;
      if (ch === '"') inString = true;
    }
  }
  return out;
}

function stripTrailingCommasOutsideStrings(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
    } else if (ch === '"') {
      out += ch;
      inString = true;
    } else if (ch === ",") {
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j])) j++;
      if (j < input.length && (input[j] === "}" || input[j] === "]")) {
        continue; // Drop trailing comma before } or ]
      }
      out += ch;
    } else {
      out += ch;
    }
  }
  return out;
}

function extractOutermostJsonObject(text: string): string {
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first !== -1 && last > first) {
    return text.slice(first, last + 1);
  }
  return text;
}

function parseModelJson(rawText: string) {
  const withoutThink = String(rawText || "").replace(/<think>[\s\S]*?<\/think>/gi, " ").trim();
  const trimmed = withoutThink.trim();
  const unfenced = trimmed
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  if (!unfenced) {
    throw new Error("AI trả về phản hồi rỗng.");
  }

  // Lượt 1: Parse trực tiếp
  try {
    return JSON.parse(unfenced);
  } catch (_e1) {}

  // Lượt 2: Cắt đúng khối { ... } ngoài cùng + bỏ dấu phẩy thừa + escape ký tự xuống dòng thô trong chuỗi
  const extracted = extractOutermostJsonObject(unfenced);
  const repaired = stripTrailingCommasOutsideStrings(escapeRawControlCharsInJsonStrings(extracted));
  try {
    return JSON.parse(repaired);
  } catch (e2) {
    // Lượt 3: Sửa trường hợp thiếu ngoặc kép quanh key đơn giản (ví dụ: { word: "..." })
    const quotedKeys = repaired.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/g, '$1"$2"$3');
    try {
      return JSON.parse(quotedKeys);
    } catch (_e3) {
      throw e2;
    }
  }
}

const PART_REVIEW_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    recognized_transcript: { type: "STRING" },
    internal_score: { type: "NUMBER" },
    level_assessment: { type: "STRING" },
    estimated_band: { type: "STRING" },
    overall_comment: { type: "STRING" },
    criteria: {
      type: "OBJECT",
      properties: {
        pronunciation_intonation: { type: "STRING" },
        grammar: { type: "STRING" },
        vocabulary_vietlish: { type: "STRING" },
        coherence_logic: { type: "STRING" }
      },
      required: ["pronunciation_intonation", "grammar", "vocabulary_vietlish", "coherence_logic"]
    },
    pronunciation_fixes: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          word: { type: "STRING" },
          ipa: { type: "STRING" },
          issue_vi: { type: "STRING" }
        },
        required: ["word", "ipa", "issue_vi"]
      }
    },
    language_corrections: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          id: { type: "INTEGER" },
          original: { type: "STRING" },
          corrected: { type: "STRING" },
          category: { type: "STRING" },
          explanation_vi: { type: "STRING" }
        },
        required: ["original", "corrected", "category", "explanation_vi"]
      }
    },
    sentence_reviews: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          section_label: { type: "STRING" },
          original_sentence: { type: "STRING" },
          pronunciation_note_vi: { type: "STRING" },
          grammar_vocab_note_vi: { type: "STRING" },
          improved_sentence: { type: "STRING" },
          status: { type: "STRING" }
        },
        required: [
          "section_label",
          "original_sentence",
          "pronunciation_note_vi",
          "grammar_vocab_note_vi",
          "improved_sentence",
          "status"
        ]
      }
    },
    prompt_checklist: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          item_vi: { type: "STRING" },
          status: { type: "STRING" },
          note_vi: { type: "STRING" }
        },
        required: ["item_vi", "status", "note_vi"]
      }
    },
    idea_expansions: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          where_vi: { type: "STRING" },
          issue_vi: { type: "STRING" },
          suggested_en: { type: "STRING" },
          meaning_vi: { type: "STRING" }
        },
        required: ["where_vi", "issue_vi", "suggested_en", "meaning_vi"]
      }
    },
    natural_spoken_version: { type: "STRING" }
  },
  required: [
    "recognized_transcript",
    "internal_score",
    "level_assessment",
    "estimated_band",
    "overall_comment",
    "criteria",
    "pronunciation_fixes",
    "language_corrections",
    "sentence_reviews",
    "prompt_checklist",
    "idea_expansions",
    "natural_spoken_version"
  ]
};

// ============================================================================
// PROMPT BUILDER CHUYÊN BIỆT CHO TỪNG PART (PART 1 / PART 2 / PART 3)
// ============================================================================
function buildPartGradingPrompt(params: {
  partNum: 1 | 2 | 3;
  testTitle: string;
  promptText: string;
  verifiedTranscript: string;
  transcriptLocked?: boolean;
  textOnlyOverride?: boolean;
  durationSec: number;
  targetLevel: string;
}) {
  const level = String(params.targetLevel || "B1").toUpperCase() === "B2" ? "B2" : "B1";
  const partNum = params.partNum;

  let partLabel = "";
  let structureGuide = "";
  let missNguyetOutline = "";
  let levelGuidance = "";

  if (partNum === 1) {
    partLabel = "VSTEP Speaking Part 1 (Social Interaction — trả lời câu hỏi ngắn về 1 hoặc 2 chủ đề quen thuộc)";
    structureGuide =
      "Mỗi câu hỏi cần trả lời trực tiếp, rõ ý trong 2–3 câu, tránh trả lời cộc lốc 1–2 từ hoặc bỏ sót câu hỏi trong chủ đề.";
    missNguyetOutline = `DÀN Ý & CÔNG THỨC NÓI PART 1 CHUẨN MISS NGUYỆT (ưu tiên bám theo khi gợi ý mở rộng ý và viết bài nói mẫu; vẫn chấm công bằng nếu thí sinh nói tự nhiên đúng đề):
  - Dạng 1 · Yes/No questions (Do/Does/Did/Have/Is/Are/Can/Should/Will...): Chiến lược 2 bước — Bước 1 trả lời trực tiếp khớp trợ động từ ("Yes, I do / No, I don't / Yes, I am...") → Bước 2 giải thích lý do hoặc lợi ích cụ thể ("because it helps me...", kèm hoạt động/ví dụ đời thường).
  - Dạng 2 · Choice questions ("Do you prefer A or B?" / "Which is more important, A or B?"): Ưu tiên Phương án 1 chọn 1 trong 2 ("I prefer A because it is more [tính từ] and helps me [lợi ích]"), hoặc Phương án 2 công nhận cả 2 ("It's hard to choose because both have their own strengths...").
  - Dạng 3 · Wh-questions (What/Which/Who/Where/When/Why/How/How often/How much time...): Chiến lược 3 bước — Bước 1 trả lời thẳng trọng tâm câu hỏi → Bước 2 thêm thông tin phụ (who/where/when/how often — mức B1) → Bước 3 mở rộng lý do, lợi ích hoặc cảm nhận/ví dụ cụ thể (mức B2).`;
    levelGuidance =
      level === "B2"
        ? `Mục tiêu Level B2 (Part 1): Trả lời trọn vẹn các câu hỏi tự nhiên đủ 3 bước (trả lời thẳng + thêm chi tiết + mở rộng lợi ích/ví dụ), có từ nối văn nói (Honestly, Actually, I'd say, I tend to...), collocations tự nhiên và mệnh đề quan hệ (which/who/where). KHÔNG ép dùng từ C1/C2 học thuật cứng nhắc.`
        : `Mục tiêu Level B1 (Part 1): Trả lời rõ ý từng câu hỏi đủ 2 bước cơ bản (trả lời thẳng + thêm lý do/thông tin ngắn gọn) bằng tiếng Anh giao tiếp đời thường, đúng ngữ pháp cơ bản, phát âm dễ nghe. KHÔNG ép dùng từ vựng phức tạp mức B2/C1.`;
  } else if (partNum === 2) {
    partLabel = "VSTEP Speaking Part 2 (Solution Discussion — chọn 1 trong 3 lựa chọn, tối đa 3 phút nói)";
    structureGuide =
      "Bố cục 3 phần theo công thức 'Chọn 1 + Khen 2 + Loại 2': Mở bài (giới thiệu tình huống & chọn 1 phương án) → Thân bài (nêu 2 lý do chọn có mở rộng + nêu lý do không chọn 2 phương án còn lại) → Kết bài (khẳng định lại lựa chọn tối ưu).";
    missNguyetOutline = `DÀN Ý & KHUNG CÂU PART 2 CHUẨN MISS NGUYỆT (ưu tiên bám theo khi nhận xét bố cục, gợi ý mở rộng và viết bài nói mẫu; vẫn chấm công bằng nếu thí sinh diễn đạt tự nhiên khác nhưng đủ ý):
  - Bước 1 · Mở bài (chọn đúng đại từ theo đề: I/me/my, We/us/our, He/him/his, She/her/her, They/them/their):
    + Chọn cho bản thân/nhóm mình: "Well, if I/we had to choose [tình huống], I/we would go for [lựa chọn]."
    + Đề xuất cho người khác: "Well, if I had to suggest [tình huống] for [him/her/them], I would recommend [lựa chọn]."
  - Bước 2 · Thân bài (Khen 2 lý do + Loại 2 phương án còn lại):
    + "First of all, [lý do chọn 1] + giải thích/mở rộng."
    + "Secondly, [lý do chọn 2] + giải thích/mở rộng."
    + "[I/We] wouldn't choose/recommend [phương án loại 1] because [lý do loại 1]."
    + "As for [phương án loại 2], it's less suitable because [lý do loại 2]."
  - Bước 3 · Kết bài: "In short, I believe [lựa chọn] is the best choice for [đối tượng] in this situation."
  - Kiểm tra kỹ ĐẠI TỪ NHÂN XƯNG (đề hỏi "You and your family" -> dùng we/us/our; đề hỏi khuyên bạn nam/nữ -> he/she). Nếu thí sinh dùng sai đại từ cho nhân vật trong tình huống, hãy chỉ ra rõ trong phần sửa câu!`;
    levelGuidance =
      level === "B2"
        ? `Mục tiêu Level B2 (Part 2): Trình bày mạch lạc đủ 3 bước Chọn 1 + Khen 2 + Loại 2 (~170–220 từ), lập luận sâu gắn sát nhân vật/hoàn cảnh tình huống, dùng collocations tự nhiên và chuẩn đại từ.`
        : `Mục tiêu Level B1 (Part 2): Trình bày đủ 3 bước Chọn 1 + Khen 2 + Loại 2 (~120–165 từ) với 2 lý do chọn dễ hiểu và lý do bỏ 2 phương án còn lại, dùng đúng đại từ. Nếu diễn đạt đơn giản nhưng rõ ý, đúng khung thì khen ngợi và giữ nguyên ý.`;
  } else {
    partLabel = "VSTEP Speaking Part 3 (Topic Development — phát triển chủ đề theo sơ đồ 3 ý gợi ý + trả lời câu hỏi mở rộng, tối đa 4 phút nói)";
    structureGuide =
      "Bố cục chuẩn Part 3: Mở bài (giới thiệu đúng dạng đề & chủ đề) → Thân bài (triển khai đủ 3 ý gợi ý trên sơ đồ có giải thích/ví dụ) → Kết bài → Chuyển ý & trả lời câu hỏi mở rộng (Follow-up questions). LƯU Ý QUAN TRỌNG: Nhánh [your own idea] KHÔNG BẮT BUỘC phải có — nếu thí sinh chỉ nói đủ 3 ý gợi ý trên sơ đồ mà không thêm ý riêng thì vẫn đạt tối đa điểm bố cục, TUYỆT ĐỐI KHÔNG trừ điểm hay đánh dấu 'Bỏ sót ý riêng'.";
    missNguyetOutline = `DÀN Ý & KHUNG CÂU PART 3 CHUẨN MISS NGUYỆT (ưu tiên bám theo khi nhận xét bố cục, gợi ý mở rộng và viết bài nói mẫu; vẫn chấm công bằng nếu thí sinh diễn đạt tự nhiên khác nhưng đủ 3 nhánh & đúng dạng đề):
  - 6 nhóm dạng đề chuẩn cần khớp đúng từ khóa: (1) Lợi ích (benefits/advantages), (2) Bất lợi (drawbacks/disadvantages), (3) Lý do/Nguyên nhân (reasons/causes), (4) Cách thức/Phương pháp (ways/solutions), (5) Đặc điểm/Phẩm chất (qualities/characteristics), (6) Yếu tố cần cân nhắc (factors).
  - QUY TẮC ĐẠI TỪ ĐẶC TRƯNG PART 3 CỦA MISS NGUYỆT: Part 3 trình bày vấn đề/xu hướng xã hội chung nên khi triển khai 3 nhánh sơ đồ, KHÔNG dùng ngôi thứ nhất (I, we, my, our); dùng chủ ngữ khách quan (people, students, individuals, workers, citizens...) và đại từ they/them/their. Nếu học viên dùng "I/we" cho luận điểm xã hội chung, hãy nhắc nhẹ trong nhận xét bố cục và chỉnh sang ngôi khách quan trong câu sửa/bài mẫu.
  - Bước 1 · Mở bài: "There are some [benefits/drawbacks/reasons/ways/qualities/factors] of [chủ đề]."
  - Bước 2 · Thân bài (3 nhánh sơ đồ, mỗi nhánh kèm giải thích/ví dụ): "One major [dạng đề] is that... Another is that... One more is that..."
  - Bước 3 · Kết bài: "In short, [chủ đề] has several clear [dạng đề]."
  - Chuyển sang Follow-up: "Now, I will answer some follow-up questions. Number 1: [trả lời thẳng vào câu hỏi, không cần đọc lại nguyên văn câu hỏi]..." (trả lời ít nhất 1 trong 3 câu).`;
    levelGuidance =
      level === "B2"
        ? `Mục tiêu Level B2 (Part 3): Phát triển đầy đủ 3 nhánh gợi ý trên sơ đồ (~200–280 từ) theo ngôi khách quan (tránh I/we), có dẫn chứng thuyết phục, chuyển ý tự nhiên và trả lời rõ các câu hỏi mở rộng (ý riêng [your own idea] chỉ là phần cộng điểm khuyến khích nếu có, không bắt buộc).`
        : `Mục tiêu Level B1 (Part 3): Triển khai được 3 ý gợi ý chính trên sơ đồ theo đúng dạng đề và ngôi khách quan (mỗi ý 1–2 câu giải thích/ví dụ đơn giản) và kết luận rõ ràng (~140–190 từ). Không bắt buộc thêm ý riêng ngoài sơ đồ và không ép từ vựng hàn lâm C1.`;
  }

  return `Bạn là giám khảo và giáo viên luyện thi VSTEP Speaking tận tâm, giàu kinh nghiệm dạy học viên Việt Nam.

THÔNG TIN BÀI THI THỬ:
- Đề thi: ${params.testTitle}
- Phần thi đang chấm: ${partLabel}
- Đề bài / Câu hỏi của phần này:
"""
${params.promptText || "(Không có văn bản đề bài — hãy nghe trực tiếp bài nói của thí sinh để chấm)"}
"""
- Trình độ mục tiêu học viên chọn: Level ${level}
- Thời lượng file ghi âm: ~${params.durationSec || 0} giây

BẢN CHÉP NGUYÊN VĂN LỜI NÓI THỰC TẾ ĐÃ NGHE TỪ FILE GHI ÂM (BẮT BUỘC BÁM SÁT 100%):
"""
${params.verifiedTranscript || "(Không nghe thấy lời nói tiếng Anh rõ ràng)"}
"""

${
  params.textOnlyOverride
    ? `CHẾ ĐỘ CHẤM THEO BẢN CHÉP CHUẨN DO GIÁO VIÊN XÁC THỰC (KHÔNG CẦN ĐÍNH KÈM AUDIO):
- BẢN CHÉP CHUẨN Ở TRÊN DO GIÁO VIÊN ĐÃ NGHE & XÁC THỰC 100%. HÃY GIỮ NGUYÊN 100% nội dung bản chép này cho trường "recognized_transcript" và trích dẫn ĐÚNG NGUYÊN VĂN cụm từ trong bản chép này vào trường "original" của "language_corrections" (TUYỆT ĐỐI KHÔNG tự đổi chữ, không sửa hay thêm bớt câu).
- Chấm chi tiết Ngữ pháp, Từ vựng/Vietlish, Bố cục & Độ hoàn thành yêu cầu Part ${partNum}, Mở rộng ý và Bản nói mẫu tự nhiên dựa 100% trên bản chép trên.
- Với mục "pronunciation_intonation" và "pronunciation_fixes": lưu ý rằng bài được chấm từ bản chép đã xác thực của Giáo viên, đồng thời chọn tối đa 3-4 từ tiếng Anh thực tế có trong bản chép trên mà học viên Việt Nam hay đọc sai trọng âm hoặc nuốt final sound gốc (/s/, /z/, /t/, /d/, /k/...) để hướng dẫn phiên âm US IPA và mẹo phát âm hữu ích.`
    : `ĐÃ ĐÍNH KÈM FILE GHI ÂM THẬT CỦA THÍ SINH:
${
  params.transcriptLocked
    ? `- BẢN CHÉP CHUẨN Ở TRÊN ĐÃ ĐƯỢC XÁC THỰC CHÍNH XÁC (từ Giáo viên hoặc hệ thống nhận diện giọng nói chuẩn). HÃY GIỮ NGUYÊN 100% nội dung bản chép này cho trường "recognized_transcript" và trích dẫn ĐÚNG NGUYÊN VĂN cụm từ trong bản chép này vào trường "original" của "language_corrections" (KHÔNG tự viết lại, KHÔNG đổi từ hay cắt bớt bản chép). Dùng file ghi âm đính kèm để đánh giá trực tiếp PHÁT ÂM, FINAL SOUND, NGỮ ĐIỆU và NHỊP NÓI.`
    : `- BẢN CHÉP NHÁP Ở TRÊN ĐƯỢC TẠO TỪ HỆ THỐNG NHẬN DIỆN GIỌNG NÓI TỰ ĐỘNG (ASR), có thể còn sót chữ ở đoạn nói nhỏ hoặc nghe nhầm từ phát âm giọng Việt. Hãy NGHE LẠI TOÀN BỘ FILE GHI ÂM từ 0:00 đến giây cuối cùng để kiểm tra và BỔ SUNG ĐẦY ĐỦ mọi từ/câu thực tế học viên đã nói vào trường "recognized_transcript" (chỉ thêm dấu chấm/phẩy tối thiểu cho dễ đọc, TUYỆT ĐỐI KHÔNG sửa lỗi ngữ pháp hay tự bịa thêm câu mà học viên không nói).
- LƯU Ý CỰC KỲ QUAN TRỌNG KHI SỬA BẢN CHÉP: Nếu trong file ghi âm bạn nghe RÕ thí sinh thực sự nói nhầm sang từ/chủ đề khác (ví dụ thí sinh thực sự nói "I drink coffee and tea" dù đề hỏi "green tea") thì PHẢI GIỮ NGUYÊN chữ "coffee" đó trong "recognized_transcript" để bắt lỗi lạc đề ở phần nhận xét (TUYỆT ĐỐI KHÔNG tự đổi "coffee" thành "green tea" thay cho thí sinh). Đồng thời TUYỆT ĐỐI CẤM điền thêm từ cho mượt câu hoặc ghép chữ từ câu cuối lên câu đầu khi học viên đang nói ngập ngừng. Chỉ sửa lại khi nghe trực tiếp thấy thí sinh nói đúng từ đó nhưng máy ASR bị nghe nhầm âm.`
}`
}
- TUYỆT ĐỐI KHÔNG tự bịa thêm câu nói hay ý tưởng mà thí sinh không nói! Mọi nhận xét, cụm trích dẫn "original" trong "language_corrections", và từ cần chỉnh trong "pronunciation_fixes" PHẢI xuất phát 100% từ bài nói thực tế của thí sinh trong file ghi âm.
- Nếu thí sinh nói lạc đề, nói tiếng Việt, nói quá ngắn hoặc chỉ nói vài câu rời rạc, hãy chấm THẲNG THẮN đúng thực tế.
- Nếu trong audio có vài chỗ quá nhỏ/nghẹt mic, hãy chấm bình thường dựa trên toàn bộ phần nghe được và nhắc nhẹ thí sinh nói to, rõ hơn trong mục Phát âm & Ngữ điệu (không tự đánh 0 điểm oan).
- Nghe kỹ file ghi âm để chấm trực tiếp PHÁT ÂM (độ rõ chữ, trọng âm từ, đặc biệt bắt lỗi mất final sound gốc /s/, /z/ như nice, house, place, office, because, always, relax, stress, bus, class, famous...) và NGỮ ĐIỆU (lên xuống giọng tự nhiên, nhấn content words, ngắt nghỉ hợp lý hay nói đều đều/ngập ngừng).

QUY TẮC ĐẶC BIỆT BẮT BUỘC PHẢI TUÂN THỦ:
- QUY TẮC 1 (BỎ QUA ĐUÔI CHIA ĐỘNG TỪ "-s", "-es", "-ed" — CHỈ BẮT FINAL SOUND CỐ HỮU CỦA TỪ):
  + BỎ QUA HOÀN TOÀN lỗi thiếu hoặc phát âm thiếu đuôi "-s", "-es", "-ed" khi chia động từ (như "it help", "he like", "worked", "visited", "makes"...). TUYỆT ĐỐI không trừ điểm, không đưa vào "language_corrections" hay "pronunciation_fixes".
  + VẪN BẮT KỸ lỗi nuốt âm cuối /s/, /z/ cố hữu của từ gốc (nice, house, place, because, always, relax, stress, class, famous, delicious...) hoặc danh từ số nhiều cần thiết.
- QUY TẮC 2 (TÍNH THEO DẠNG LỖI — KHÔNG CỘNG DỒN LẶP LỖI):
  + Nếu thí sinh sai cùng 1 từ phát âm 3 lần hoặc lặp cùng 1 dạng lỗi ngữ pháp/Vietlish nhiều lần, CHỈ TÍNH 1 LỖI DUY NHẤT và chỉ liệt kê 1 lần.
- QUY TẮC 3 (CHẤM NGHIÊM TÚC ĐÚNG CHUẨN VSTEP — CẤM NƯƠNG TAY, ĐIỂM NỘI BỘ BƯỚC 0.25 & QUY ĐỔI MỨC):
  + Tính điểm nội bộ thang 10 làm tròn bước 0.25 vào trường "internal_score" và đối chiếu KHẮT KHE với độ dài + mức hoàn thành nhiệm vụ:
    * 0.00 – 3.50 : "Chưa đạt B1" — BẮT BUỘC cho mức này (thậm chí chỉ 1.00–2.50 nếu lạc đề hoàn toàn) trong các trường hợp sau:
      - Nói lạc chủ đề, không bám đề, chỉ đọc lại đề bài, hoặc KHÔNG giải quyết được tình huống/câu hỏi đề yêu cầu (trừ nặng xuống 1.00–2.50 nếu lạc đề hoàn toàn).
      - Part 1: dưới ~50 từ, HOẶC bỏ sót nguyên 1 trong 2 chủ đề (≥ 3 câu hỏi), HOẶC trả lời sai trọng tâm/lạc chủ đề từ 2 câu trở lên.
      - Part 2: dưới ~70 từ, HOẶC không chọn rõ 1 phương án trong 3 phương án đề cho, HOẶC chọn phương án nhưng KHÔNG giải quyết được tình huống (chỉ đưa lý do sáo rỗng/vô nghĩa kiểu "because it's the first one", "because it is good", "she has really working" mà không gắn với bối cảnh thực tế của đề), HOẶC dưới ~95 từ mà bỏ sót phản biện 2 phương án còn lại.
      - Part 3: dưới ~80 từ, HOẶC bỏ sót ≥ 2 trong 3 nhánh gợi ý chính trên sơ đồ, HOẶC chỉ đọc tên ý gợi ý mà không giải thích/phát triển ý, HOẶC nói lạc chủ đề.
    * 3.75        : "Xấp xỉ B1" — Nói được ý cơ bản có liên quan đến đề nhưng vẫn còn ngắn/thiếu 1 phần nhiệm vụ (vd Part 2 ~75–95 từ có lý do tạm hiểu nhưng quên phản biện 2 phương án còn lại; Part 3 mới triển khai 1–2 ý sơ sài).
    * 4.00 – 5.50 : "Đạt B1" — CHỈ cho Đạt B1 khi BÁM SÁT ĐỀ, giải quyết được tình huống/trả lời trúng trọng tâm và đủ độ dài tối thiểu bằng câu cơ bản dễ hiểu (Part 1 ≥ ~70 từ phủ cả 2 chủ đề; Part 2 ≥ ~95–100 từ chọn đúng 1 phương án có lý do thực tế giải quyết tình huống + có đề cập/loại phương án còn lại; Part 3 ≥ ~100 từ triển khai được ít nhất 2–3 nhánh gợi ý có giải thích rõ). TUYỆT ĐỐI KHÔNG cho ≥ 4.00 nếu bài nói cụt ngủn, không giải quyết tình huống, hoặc bỏ sót hẳn phần phản biện!
    * 5.75        : "Xấp xỉ B2"
    * 6.00 – 8.50 : "Đạt B2" — Bám sát đề 100%, giải quyết tình huống thuyết phục, đúng từ khóa dạng đề (factors/reasons/ways/benefits...), phát triển ý mạch lạc có ví dụ (Part 1 ≥ 110 từ, Part 2 ≥ 135 từ đủ chọn + phản biện 2 phương án, Part 3 ≥ 155 từ đủ 3 nhánh + follow-up), từ vựng tự nhiên.
    * 8.75        : "Xấp xỉ C1"
    * 9.00 – 10.00: "Đạt C1"
  + TUYỆT ĐỐI KHÔNG viết con số điểm (ví dụ 5.5/10, 6.25 điểm...) trong "overall_comment", "level_assessment" hay "criteria".

YÊU CẦU CHẤM CHI TIẾT & ĐỐI CHIẾU SÁT ĐỀ BÀI CHO PART ${partNum}:
1. Đối chiếu Bố cục, Dạng đề & Mức độ giải quyết tình huống / câu hỏi: ${structureGuide}
   ${missNguyetOutline}
   - QUAN TRỌNG — CHẤM BÁM SÁT ĐỀ & BẮT LỖI KHÔNG GIẢI QUYẾT TÌNH HUỐNG / LẠC ĐỀ / HỌC VẸT KHUNG:
     * Đối chiếu thật chặt từng chi tiết, đối tượng, hoàn cảnh và từ khóa dạng đề trong phần "Đề bài / Câu hỏi của phần này" với bài nói thực tế của thí sinh.
     * Ở Part 2 (Solution Discussion): KHÔNG BAO GIỜ khen "đúng đề" chỉ vì thí sinh nhắc tên phương án! Phải kiểm tra xem thí sinh có thực sự **giải quyết tình huống đề cho** hay không (chọn 1 trong 3 phương án + đưa lý do logic gắn đúng nhân vật/hoàn cảnh/mục tiêu đề bài + phản biện 2 phương án còn lại). Nếu thí sinh chỉ nói lý do vô nghĩa/sáo rỗng (như "because it's the first one"), chọn ngoài 3 phương án, hoặc nói lan man không giải quyết được vấn đề trong tình huống → PHẢI chỉ rõ là **chưa giải quyết được tình huống đề bài** và chấm mạnh tay ở mức Chưa đạt B1 (≤ 3.50, hoặc ≤ 2.50 nếu lạc hoàn toàn)!
     * Ở Part 3: nếu đề hỏi **factors** (các yếu tố cần cân nhắc), **reasons** (lý do), **causes** (nguyên nhân), **effects/impacts** (ảnh hưởng), **solutions/ways** (giải pháp/cách), hoặc **drawbacks/disadvantages** (bất lợi) nhưng thí sinh lại học vẹt khung và nói thành **"benefits / advantages"** (hoặc ngược lại), hay chỉ đọc vẹt tên 3 nhánh mà không giải thích → PHẢI bắt lỗi ngay và trừ điểm phần Bố cục & Mạch logic!
     * Ở Part 1: nếu đề hỏi về chủ đề này (vd: *green tea*) nhưng thí sinh lại nói lạc sang chủ đề khác (vd: *coffee*), hoặc hỏi *When* nhưng trả lời *Where*, hỏi *Why* nhưng không đưa lý do thực tế, hoặc bỏ sót câu hỏi → PHẢI bắt lỗi lạc đề/sai trọng tâm ngay!
2. Định hướng trình độ: ${levelGuidance}
3. "pronunciation_fixes": chọn 3–6 TỪ KHÁC NHAU (tối đa 6 từ) mà thí sinh phát âm chưa chuẩn, đọc lệch sang từ khác (vd: "often" nghe thành "open", "helps" nghe thành "says", "drink it" nghe thành "drink kid"), sai trọng âm hoặc mất final sound gốc (mỗi từ chỉ 1 lần, kèm US IPA & mẹo đọc cụ thể; không liệt kê đuôi chia động từ -s/-es/-ed). Nếu phát âm thật sự chuẩn trả về [].
4. "language_corrections" (CHẤM KỸ LỖI NÓI THỰC SỰ — TUYỆT ĐỐI KHÔNG SỬA LỖI CHÍNH TẢ/DẤU CÂU KIỂU BÀI VIẾT):
   - ĐÂY LÀ BÀI THI NÓI (SPEAKING), KHÔNG PHẢI BÀI VIẾT (WRITING)!
   - **TUYỆT ĐỐI CẤM** đưa vào "language_corrections" những sửa đổi không phải lỗi nói:
     * CẤM sửa dấu câu (thêm/bớt dấu chấm ".", dấu phẩy ",", viết hoa/thường do máy nhận diện giọng nói chép liền câu).
     * CẤM sửa chữ số sang chữ viết ("Number 1/2/3" <-> "Number one/two/three", "5" <-> "five"...).
     * CẤM sửa thêm dấu thanh tiếng Việt cho tên món ăn/địa danh ("banh mi" <-> "bánh mì", "pho" <-> "phở", "bun cha" <-> "bún chả", "Da Lat" <-> "Đà Lạt"...) — trong bài thi Nói tiếng Anh hoàn toàn KHÔNG chấm dấu tiếng Việt!
     * CẤM sửa vặt / viết lại những câu vốn ĐÃ ĐÚNG NGỮ PHÁP và tự nhiên ở Level ${level} (ví dụ: "It helps me improve my mood" đã hoàn toàn chuẩn, CẤM xóa "me" thành "It helps improve my mood"!).
     * Nếu bài nói của thí sinh đã khá chuẩn và chỉ có 1–3 lỗi thật sự (hoặc 0 lỗi), CHỈ liệt kê đúng các lỗi thật đó (hoặc trả về []) — TUYỆT ĐỐI KHÔNG bịa thêm lỗi vặt/dấu câu cho đủ số lượng!
   - Ngược lại, rà soát LẦN LƯỢT từ đầu đến cuối "recognized_transcript" và BẮT BUỘC gạch đỏ sửa ĐẦY ĐỦ (tối đa 12 mục) nếu xuất hiện các lỗi NÓI THỰC SỰ sau:
     * **Lỗi nói lạc chủ đề / sai từ khóa chính của đề:** nếu đề hỏi về một chủ đề cụ thể (vd: *green tea*) mà thí sinh nói lệch sang từ khóa/chủ đề khác (vd: *coffee*, *milk tea*), BẮT BUỘC gạch đỏ cụm từ lạc đề đó và sửa xanh về đúng chủ đề của đề (*green tea*), giải thích rõ *"Lạc đề: Đề bài hỏi về green tea, không phải coffee"*.
     * **Lỗi dùng nhầm từ khóa dạng đề / lệch đề do học vẹt khung:** nếu đề Part 3 hỏi *factors / reasons / causes / solutions / effects / drawbacks* mà thí sinh nói *"benefits"* hoặc *"advantages"* (vd: *"some benefits of applying for a job"*, *"One major benefit is the salary"*), BẮT BUỘC đưa nguyên cụm chứa *"benefit(s)/advantage(s)"* vào "language_corrections", sửa xanh thành đúng từ khóa đề (factors / reasons / ways...), gắn category "Từ vựng tự nhiên" và giải thích rõ *"Đề bài hỏi yếu tố cân nhắc (factors), không phải lợi ích (benefits)"*.
     * Lỗi lặp từ / đọc lệch nghĩa / nối âm sai làm sai từ (vd: "drink drink kid" / "drink kid" -> "drink it", "I open green tea" -> "I often drink green tea", "It says me" -> "It helps me").
     * Lỗi cấu trúc câu & ngữ pháp rõ ràng: thiếu chủ ngữ/động từ, câu cụt ("After a busy day or feel tired" -> "after a busy day or when I feel tired"), sai trật tự từ ("I ever have been" -> "I have been"), thiếu/sai mạo từ a/an/the ("to crowded place" -> "to a crowded place", "the healthy lifestyle" -> "a healthy lifestyle"), sai chia to be hoặc sai thì rõ ràng ("When I were there, I feel" -> "When I was there, I felt").
     * Lỗi Vietlish / diễn đạt không tự nhiên hoặc sai nghĩa ("it's happy with my mind" -> "it makes me feel happy" / "it puts me in a good mood", "spend time with some people" -> "spend time with them").
   - LƯU Ý: KHÔNG gạch lỗi đối với tên riêng món ăn/địa danh Việt Nam dùng hợp lý làm ví dụ (như "hu tieu muc", "banh canh", "pho", "bun bo", "banh mi", "bun cha", "Da Lat", "Vung Tau"...).
   - "original" PHẢI trích NGUYÊN VĂN cụm 2–12 từ xuất hiện chính xác trong "recognized_transcript" (chỉ khoanh ĐÚNG cụm có lỗi, KHÔNG gạch đỏ dài cả đoạn 20–30 từ nếu chỉ sai 1–2 từ ở cuối!); "category" chỉ nhận đúng 1 trong 3 nhãn: "Vietlish", "Từ vựng tự nhiên", hoặc "Ngữ pháp".
5. "sentence_reviews" (MỔ XẺ CHI TIẾT TỪNG CÂU — BẮT BUỘC ĐẦY ĐỦ 100%, CẤM BỎ SÓT / NHẢY CÓC):
   - Tách toàn bộ bài nói trong "recognized_transcript" thành từng câu/ý nói hoàn chỉnh THEO ĐÚNG THỨ TỰ TUẦN TỰ từ câu đầu đến câu cuối cùng (tối đa 18 câu; KHÔNG ĐƯỢC bỏ sót hay nhảy cóc bất kỳ câu nào ở giữa như câu cuối Topic 1 hoặc câu đầu Topic 2, và TUYỆT ĐỐI KHÔNG cắt cụt nửa câu bỏ mất vế sau!).
   - Với MỖI CÂU, ghi rõ đủ 6 trường:
     * "section_label": ghi chính xác câu này thuộc phần/chủ đề/câu hỏi nào:
       + Ở Part 1: bám thật chặt theo lời dẫn chuyển chủ đề ("Let's talk about ...") và ("Number one / two / three") trong bài nói (ví dụ: "Topic 1 (Green tea) · Number 1", "Topic 1 (Green tea) · Number 3", "Topic 2 (Crowded place) · Number 1"). Chú ý: mọi câu giải thích đứng TRƯỚC lời chuyển "Let's talk about [Topic 2]" vẫn thuộc Topic 1 (ví dụ vẫn thuộc Number 3 của Topic 1), TUYỆT ĐỐI KHÔNG gán nhầm sang Topic 2!
       + Ở Part 2 / Part 3: ghi ngắn gọn phần bố cục (ví dụ: "Mở bài", "Thân bài - Lý do chọn", "Phản biện 2 phương án", "Kết bài", "Ý 1", "Follow-up").
     * "original_sentence": nguyên văn trọn vẹn cả câu thí sinh đã nói trong bản chép (có thể giữ lời dẫn ngắn như "Number three. ..." để dễ đối chiếu, KHÔNG cắt nửa chừng).
     * "pronunciation_note_vi": nhận xét cụ thể lỗi phát âm, nối âm lệch, trọng âm hoặc mất final sound gốc của riêng câu này (vd: nối "drink it" nghe thành "drink kid", đọc "often" thành "open", mất âm /s/ cuối "place"...; bỏ qua đuôi chia động từ -s/-es/-ed; nếu câu này đọc rõ ghi ngắn "Phát âm câu này khá rõ, dễ nghe.").
     * "grammar_vocab_note_vi": chỉ rõ mọi lỗi ngữ pháp, nói lạc chủ đề (vd: đề hỏi *green tea* nhưng nói *coffee*), dùng nhầm từ khóa dạng đề (vd: đề hỏi factors nhưng nói benefit), thiếu chủ ngữ/động từ, câu cụt, sai mạo từ a/an/the, sai thì, lặp từ hoặc lỗi Vietlish của riêng câu này (nếu câu này đúng ngữ pháp, đúng ý đề & tự nhiên ghi ngắn "Ngữ pháp, từ vựng và ý đúng yêu cầu đề.").
     * "improved_sentence": câu tiếng Anh sửa lại hoàn chỉnh cả câu (giữ trọn ý chính cả vế đầu và vế sau), chuẩn dạng đề và ĐÚNG CHỦ ĐỀ của đề bài (ví dụ đề hỏi về "green tea" thì kể cả khi thí sinh lỡ nói nhầm sang "coffee", câu sửa PHẢI chỉnh lại thành "green tea", TUYỆT ĐỐI KHÔNG giữ "coffee"!), tự nhiên ở Level ${level}.
     * "status": chỉ nhận "good" (câu đã ổn, đúng đề) hoặc "needs_fix" (câu có lỗi phát âm, ngữ pháp, Vietlish, lạc chủ đề hoặc lệch từ khóa dạng đề).
6. "prompt_checklist" (BẢNG ĐỐI CHIẾU TỪNG YÊU CẦU ĐỀ BÀI & GIẢI QUYẾT TÌNH HUỐNG — BẮT BUỘC CHẤM NGHIÊM):
   - Liệt kê lần lượt từng yêu cầu cụ thể có trong đề bài Part ${partNum} đang chấm:
     * Nếu Part 1: liệt kê đủ từng câu hỏi trong cả 2 chủ đề (tối đa 6 câu) + kiểm tra thật kỹ xem thí sinh có trả lời ĐÚNG CHỦ ĐỀ và TRÚNG TRỌNG TÂM câu hỏi không (green tea / When / Where / Why...); nếu lạc chủ đề (vd nói sang coffee), chỉ lặp câu hỏi, hoặc trả lời sai trọng tâm → bắt buộc gắn "mismatch".
     * Nếu Part 2: liệt kê đủ 4 mục kiểm tra khắt khe: (1) Chọn rõ đúng 1 trong 3 phương án đề cho; (2) Nêu lý do cụ thể, hợp lý để giải quyết tình huống đề bài (CHỈ gắn "covered" khi có lập luận hợp lý gắn bối cảnh đề; nếu lý do sáo rỗng/vô nghĩa kiểu "because it's the first one" hoặc không giải quyết tình huống → BẮT BUỘC gắn "mismatch"!); (3) Phản biện & nêu lý do loại 2 phương án còn lại; (4) Đúng nhân vật, hoàn cảnh & mục tiêu tình huống trong đề.
     * Nếu Part 3: liệt kê ĐÚNG 5 mục: (1) Đúng dạng đề (vd hỏi factors/reasons/ways hay benefits); (2), (3), (4) TÁCH RIÊNG 3 nhánh gợi ý chính trên sơ đồ thành 3 mục riêng (KHÔNG gộp 3 nhánh thành 1 mục; nếu chỉ đọc tên nhánh mà không giải thích thì gắn "mismatch"); (5) GỘP CHUNG "Các câu Follow-up" thành 1 mục duy nhất (KHÔNG tách thành 3 mục Follow-up riêng gây trừ điểm oan! Nếu thí sinh đã trình bày tốt 3 nhánh sơ đồ + ít nhất 1 câu Follow-up thì bài VẪN ĐẠT B1 4.5–5.5, chỉ chưa lên Đạt B2 nếu còn bỏ sót câu Follow-up). KHÔNG tạo mục kiểm tra "Ý riêng (Your own idea)" và KHÔNG đánh dấu thiếu ý riêng vì nhánh này không bắt buộc!
   - Mỗi mục trả về: "item_vi" (tên ngắn gọn yêu cầu đề), "status" (chỉ nhận "covered" = Đúng đề & giải quyết được yêu cầu, "mismatch" = Lạc chủ đề / Lệch dạng đề / Không giải quyết được tình huống / Lý do sáo rỗng vô nghĩa, hoặc "missing" = Bỏ sót), "note_vi" (nhận xét thẳng thắn ngắn gọn 1 câu).
7. "idea_expansions": tối đa 4 mục chỉ rõ chỗ ý tưởng còn "cụt" hoặc câu hỏi/nhánh sơ đồ chính bị thí sinh bỏ sót (KHÔNG yêu cầu hay nhắc thiếu "Ý riêng [your own idea]" ở Part 3), kèm 1–2 câu tiếng Anh mẫu chuẩn Level ${level} bám sát Dàn ý & mẫu câu Miss Nguyệt ở trên và nghĩa tiếng Việt.
8. "natural_spoken_version": viết lại 1 bài nói mẫu hoàn chỉnh, ĐÚNG CHỦ ĐỀ, ĐÚNG DẠNG ĐỀ BÀI và BÁM SÁT DÀN Ý / KHUNG CÂU MISS NGUYỆT (Part 1 trả lời đủ bước theo dạng Yes/No – Choice – Wh-; Part 2 đúng khung Chọn 1 + Khen 2 + Loại 2 & chuẩn đại từ; Part 3 đúng khung 6 dạng đề & dùng ngôi khách quan tránh I/we — KHÔNG hùa theo phần nói lạc đề), tự nhiên ở chuẩn Level ${level} dựa trên các ý phù hợp của thí sinh.
9. Nếu file ghi âm im lặng / chỉ có tiếng ồn / không có tiếng Anh: đặt "internal_score": 0, "estimated_band": "Chưa đạt B1", nhắc nhẹ thí sinh kiểm tra micro và gợi ý cách trả lời.

TRẢ VỀ DUY NHẤT MỘT JSON HỢP LỆ (không bọc markdown):
{
  "recognized_transcript": "Lời nói tiếng Anh thực tế nghe được từ file âm thanh",
  "internal_score": 5.5,
  "level_assessment": "Nhận xét ngắn gọn 1 cụm về mức độ đáp ứng (không ghi điểm số)",
  "estimated_band": "Đạt B1",
  "overall_comment": "2-3 câu nhận xét tổng quan tiếng Việt (khen điểm tốt trước, chỉ rõ trọng tâm cần cải thiện; tuyệt đối không ghi điểm số).",
  "criteria": {
    "pronunciation_intonation": "Nhận xét độ dễ nghe, final sound gốc và ngữ điệu/nhịp nói",
    "grammar": "Nhận xét ngữ pháp & chia thì (bỏ qua lỗi quên -s/-es/-ed chia động từ)",
    "vocabulary_vietlish": "Nhận xét cách dùng từ tự nhiên và lỗi Vietlish nếu có",
    "coherence_logic": "Nhận xét bố cục, độ hoàn thành yêu cầu Part ${partNum} và mạch logic"
  },
  "pronunciation_fixes": [
    {
      "word": "từ cần chỉnh",
      "ipa": "/phiên âm US IPA/",
      "issue_vi": "Mô tả lỗi và mẹo đọc chuẩn"
    }
  ],
  "language_corrections": [
    {
      "id": 1,
      "original": "cụm nguyên văn trong transcript",
      "corrected": "cách nói tự nhiên chuẩn Level ${level}",
      "category": "Vietlish",
      "explanation_vi": "Giải thích ngắn gọn dễ hiểu"
    }
  ],
  "sentence_reviews": [
    {
      "section_label": "Topic 1 · Number 1 (hoặc Mở bài / Ý 1)",
      "original_sentence": "Nguyên văn trọn vẹn 1 câu thí sinh đã nói",
      "pronunciation_note_vi": "Nhận xét phát âm & nối âm của câu này",
      "grammar_vocab_note_vi": "Nhận xét ngữ pháp, dùng từ/dạng đề & Vietlish của câu này",
      "improved_sentence": "Câu nói lại chuẩn tự nhiên và đúng đề ở Level ${level}",
      "status": "needs_fix"
    }
  ],
  "prompt_checklist": [
    {
      "item_vi": "Yêu cầu / Câu hỏi / Nhánh sơ đồ trong đề",
      "status": "covered",
      "note_vi": "Đã trả lời đúng đề hay bị lệch dạng đề/bỏ sót"
    }
  ],
  "idea_expansions": [
    {
      "where_vi": "Vị trí ý tưởng còn cụt / thiếu",
      "issue_vi": "Hướng mở rộng sao cho logic & đủ ý",
      "suggested_en": "1-2 câu tiếng Anh mẫu chuẩn Level ${level}",
      "meaning_vi": "Nghĩa tiếng Việt"
    }
  ],
  "natural_spoken_version": "Phiên bản bài nói hoàn chỉnh tự nhiên giữ nguyên ý thí sinh ở Level ${level}"
}`;
}

interface SubmissionRow {
  id: string;
  student_key: string;
  student_name: string;
  class_code: string;
  test_id: number;
  test_title?: string;
  target_level?: string;
  prompt_part1?: string;
  prompt_part2?: string;
  prompt_part3?: string;
  audio_path_p1?: string;
  audio_path_p2?: string;
  audio_path_p3?: string;
  duration_p1?: number;
  duration_p2?: number;
  duration_p3?: number;
  status?: string;
  submitted_at?: string;
  release_at?: string;
  teacher_score?: string;
  teacher_feedback?: string;
  created_at?: string;
  updated_at?: string;
}

interface ReviewRow {
  id: string;
  submission_id: string;
  status?: string;
  release_at?: string;
  review_json?: Record<string, unknown> | null;
  error_message?: string;
  retry_count?: number;
  student_seen_at?: string | null;
  updated_at?: string;
}

function normalizeSpokenComparable(text: string): string {
  const digitMap: Record<string, string> = {
    "0": "zero",
    "1": "one",
    "2": "two",
    "3": "three",
    "4": "four",
    "5": "five",
    "6": "six",
    "7": "seven",
    "8": "eight",
    "9": "nine",
    "10": "ten"
  };
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .replace(/\bi'm\b/g, "i am")
    .replace(/\bit's\b/g, "it is")
    .replace(/\bthat's\b/g, "that is")
    .replace(/\bthere's\b/g, "there is")
    .replace(/\bthey're\b/g, "they are")
    .replace(/\bwe're\b/g, "we are")
    .replace(/\byou're\b/g, "you are")
    .replace(/\bdon't\b/g, "do not")
    .replace(/\bdoesn't\b/g, "does not")
    .replace(/\bdidn't\b/g, "did not")
    .replace(/\bcan't\b/g, "cannot")
    .replace(/\bwon't\b/g, "will not")
    .replace(/\bisn't\b/g, "is not")
    .replace(/\baren't\b/g, "are not")
    .replace(/\bi've\b/g, "i have")
    .replace(/\bi'd\b/g, "i would")
    .replace(/\b(0|1|2|3|4|5|6|7|8|9|10)\b/g, m => digitMap[m] || m)
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isNonSpokenOrCosmeticFix(original: string, corrected: string, explanationVi: string): boolean {
  const normOrig = normalizeSpokenComparable(original);
  const normCorr = normalizeSpokenComparable(corrected);
  // 1. Nếu phát âm ra giống hệt nhau (chỉ khác dấu câu, viết hoa, chữ số "3" vs "three", dấu tiếng Việt "banh mi" vs "bánh mì", viết tắt) -> BỎ NGAY!
  if (!normOrig || !normCorr || normOrig === normCorr) return true;

  // 2. Nếu chỉ thêm đúng 1 chữ "and" vào danh sách liệt kê món ăn/tên riêng (hoặc đổi dấu tiếng Việt + thêm "and") -> BỎ!
  const origTokens = normOrig.split(" ");
  const corrTokens = normCorr.split(" ");
  if (
    corrTokens.length === origTokens.length + 1 &&
    corrTokens.filter(t => t !== "and").join(" ") === origTokens.filter(t => t !== "and").join(" ") &&
    /(?:such as|like|for example|banh mi|pho|bun)/i.test(normOrig)
  ) {
    return true;
  }

  // 3. Nếu chỉ xóa đại từ đúng ngữ pháp sau "help(s)" (vd: "helps me improve" -> "helps improve") -> BỎ!
  if (
    origTokens.length === corrTokens.length + 1 &&
    normOrig.replace(/\b(helps?)\s+(me|us|you|them|people)\s+([a-z]+)/g, "$1 $3") === normCorr
  ) {
    return true;
  }

  // 4. Nếu lời giải thích chỉ nói về dấu câu / viết hoa / chính tả / số sang chữ / dấu tiếng Việt
  if (
    /(?:dấu chấm|dấu phẩy|dấu câu|viết hoa|chính tả|dấu tiếng việt|dấu thanh|viết bằng chữ|chữ số)/i.test(
      explanationVi
    ) &&
    Math.abs(origTokens.length - corrTokens.length) <= 1
  ) {
    return true;
  }

  return false;
}

function normalizePartReview(raw: Record<string, unknown>, partNum: 1 | 2 | 3) {
  const rawScore = Number(raw?.internal_score);
  const hasValidScore =
    Number.isFinite(rawScore) && raw?.internal_score !== "" && raw?.internal_score !== null && raw?.internal_score !== undefined;
  const roundedScore = hasValidScore ? roundQuarterStep(rawScore) : 0;

  const seenPronWords = new Set<string>();
  const pronFixes = Array.isArray(raw?.pronunciation_fixes)
    ? raw.pronunciation_fixes
        .map((p: Record<string, unknown>) => ({
          word: String(p?.word || "").trim(),
          ipa: String(p?.ipa || "").trim(),
          issue_vi: String(p?.issue_vi || "").trim()
        }))
        .filter((p: { word: string; issue_vi: string }) => {
          if (!p.word || !p.issue_vi) return false;
          if (isIgnoredVerbInflectionPronFix(p.word, p.issue_vi)) return false;
          const k = p.word.toLowerCase().replace(/[^a-z0-9']/g, "");
          if (!k || seenPronWords.has(k)) return false;
          seenPronWords.add(k);
          return true;
        })
        .slice(0, 6)
    : [];

  const seenLangKeys = new Set<string>();
  const langCorrections = Array.isArray(raw?.language_corrections)
    ? raw.language_corrections
        .map((c: Record<string, unknown>) => ({
          original: String(c?.original || "").trim(),
          corrected: String(c?.corrected || "").trim(),
          category: String(c?.category || "Từ vựng tự nhiên").trim(),
          explanation_vi: String(c?.explanation_vi || "").trim()
        }))
        .filter((c: { original: string; corrected: string; category: string; explanation_vi: string }) => {
          if (!c.original || !c.corrected) return false;
          if (c.original.toLowerCase() === c.corrected.toLowerCase()) return false;
          if (isIgnoredVerbInflectionFix(c.original, c.corrected, c.category, c.explanation_vi)) return false;
          if (isNonSpokenOrCosmeticFix(c.original, c.corrected, c.explanation_vi)) return false;
          const k = `${c.category.toLowerCase()}__${c.original.toLowerCase().replace(/[^a-z0-9\s']/g, "").trim()}`;
          if (seenLangKeys.has(k)) return false;
          seenLangKeys.add(k);
          return true;
        })
        .slice(0, 12)
        .map((c: { original: string; corrected: string; category: string; explanation_vi: string }, idx: number) => ({
          id: idx + 1,
          ...c
        }))
    : [];

  const sentenceReviews = Array.isArray(raw?.sentence_reviews)
    ? raw.sentence_reviews
        .map((sr: Record<string, unknown>) => {
          const origS = String(sr?.original_sentence || "").trim();
          const impS = String(sr?.improved_sentence || "").trim();
          const pronNote = stripNumericScores(String(sr?.pronunciation_note_vi || "").trim());
          let gvNote = stripNumericScores(String(sr?.grammar_vocab_note_vi || "").trim());
          let status = String(sr?.status || "").trim().toLowerCase() === "good" ? "good" : "needs_fix";
          // Nếu câu sửa lại phát âm giống hệt câu gốc (chỉ sửa dấu câu / "3"->"three" / dấu tiếng Việt) -> không gắn lỗi viết!
          if (origS && impS && isNonSpokenOrCosmeticFix(origS, impS, gvNote)) {
            gvNote = "Ngữ pháp, từ vựng và ý đúng yêu cầu đề.";
            if (/khá rõ|dễ nghe|tốt|ổn|không có lỗi/i.test(pronNote) || !pronNote) {
              status = "good";
            }
          }
          return {
            section_label: stripNumericScores(String(sr?.section_label || "").trim()),
            original_sentence: origS,
            pronunciation_note_vi: pronNote,
            grammar_vocab_note_vi: gvNote,
            improved_sentence: impS,
            status
          };
        })
        .filter(
          (sr: { original_sentence: string; improved_sentence: string }) =>
            sr.original_sentence || sr.improved_sentence
        )
        .slice(0, 18)
    : [];

  const promptChecklist = Array.isArray(raw?.prompt_checklist)
    ? raw.prompt_checklist
        .map((pc: Record<string, unknown>) => {
          const st = String(pc?.status || "").trim().toLowerCase();
          const cleanStatus = st === "covered" || st === "mismatch" || st === "missing" ? st : "covered";
          return {
            item_vi: stripNumericScores(String(pc?.item_vi || "").trim()),
            status: cleanStatus,
            note_vi: stripNumericScores(String(pc?.note_vi || "").trim())
          };
        })
        .filter((pc: { item_vi: string; status: string; note_vi: string }) => {
          if (!pc.item_vi && !pc.note_vi) return false;
          // [your own idea] không bắt buộc ở Part 3 -> không bao giờ hiển thị cảnh báo thiếu/bỏ sót
          if (partNum === 3 && pc.status === "missing" && /ý riêng|your own idea/i.test(`${pc.item_vi} ${pc.note_vi}`)) {
            return false;
          }
          return true;
        })
        .slice(0, 10)
    : [];

  const ideaExpansions = Array.isArray(raw?.idea_expansions)
    ? raw.idea_expansions
        .map((it: Record<string, unknown>) => ({
          where_vi: String(it?.where_vi || "").trim(),
          issue_vi: String(it?.issue_vi || "").trim(),
          suggested_en: String(it?.suggested_en || "").trim(),
          meaning_vi: String(it?.meaning_vi || "").trim()
        }))
        .filter((it: { suggested_en: string; issue_vi: string }) => it.suggested_en || it.issue_vi)
        .slice(0, 4)
    : [];

  const critObj = (raw?.criteria && typeof raw.criteria === "object" ? raw.criteria : {}) as Record<string, unknown>;
  const recognizedTranscript = String(raw?.recognized_transcript || "").trim();
  const realWords = countRealWords(recognizedTranscript);
  const coveredCount = promptChecklist.filter(pc => pc.status === "covered").length;
  const missingCount = promptChecklist.filter(pc => pc.status === "missing").length;
  const mismatchCount = promptChecklist.filter(pc => pc.status === "mismatch").length;

  // Thanh chắn điểm chuẩn VSTEP chống chấm nương tay khi bài nói quá ngắn, lạc đề hoặc không giải quyết tình huống
  let scoreCap = 10;
  if (realWords < 2) {
    scoreCap = 0;
  } else if (promptChecklist.length > 0 && coveredCount === 0) {
    // Lạc đề hoàn toàn / không đáp ứng đúng bất kỳ yêu cầu nào của đề
    scoreCap = Math.min(scoreCap, 2.0);
  } else if (partNum === 1) {
    if (realWords < 25) scoreCap = Math.min(scoreCap, 2.5);
    else if (realWords < 50) scoreCap = Math.min(scoreCap, 3.5);
    if (missingCount >= 3 || mismatchCount >= 2) scoreCap = Math.min(scoreCap, 3.5);
    else if (missingCount >= 2 && realWords < 80) scoreCap = Math.min(scoreCap, 3.75);
    if (mismatchCount >= 1) scoreCap = Math.min(scoreCap, 4.75);
  } else if (partNum === 2) {
    if (realWords < 35) scoreCap = Math.min(scoreCap, 2.5);
    else if (realWords < 70) scoreCap = Math.min(scoreCap, 3.5);
    if (mismatchCount >= 2) scoreCap = Math.min(scoreCap, 2.5);
    else if (mismatchCount >= 1) scoreCap = Math.min(scoreCap, 3.5);
    if (missingCount >= 1 && realWords < 95) scoreCap = Math.min(scoreCap, 3.5);
    else if (missingCount >= 1) scoreCap = Math.min(scoreCap, 4.75);
  } else {
    // Part 3: Tách riêng lỗi bỏ sót nhánh chính trên sơ đồ (coreMissingCount) với bỏ sót câu Follow-up (followUpMissingCount).
    // Học viên trình bày đủ 3 nhánh sơ đồ rõ ràng (≥ 95 từ) nhưng chỉ kịp trả lời 1 câu Follow-up VẪN ĐẠT B1 bình thường (không bị kéo oan xuống 3.5)!
    const isFollowUpItem = (pc: { item_vi: string; note_vi: string }) =>
      /follow[\s-]*up|câu hỏi phụ|câu hỏi mở rộng/i.test(`${pc.item_vi} ${pc.note_vi}`);
    const coreMissingCount = promptChecklist.filter(pc => pc.status === "missing" && !isFollowUpItem(pc)).length;
    const followUpMissingCount = promptChecklist.filter(pc => pc.status === "missing" && isFollowUpItem(pc)).length;

    if (realWords < 40) scoreCap = Math.min(scoreCap, 2.5);
    else if (realWords < 75) scoreCap = Math.min(scoreCap, 3.5);
    if (mismatchCount >= 2) scoreCap = Math.min(scoreCap, 3.0);
    else if (mismatchCount >= 1 && coreMissingCount >= 1) scoreCap = Math.min(scoreCap, 3.5);
    else if (mismatchCount >= 1) scoreCap = Math.min(scoreCap, 4.75);
    if (coreMissingCount >= 2) scoreCap = Math.min(scoreCap, 3.5);
    else if (coreMissingCount >= 1 && realWords < 100) scoreCap = Math.min(scoreCap, 3.75);
    if (followUpMissingCount >= 2) scoreCap = Math.min(scoreCap, 5.75);
  }

  const finalScore = hasValidScore ? roundQuarterStep(Math.min(roundedScore, scoreCap)) : 0;
  const finalBand = hasValidScore
    ? scoreToBandLabel(finalScore)
    : normalizeLevelBandLabel(String(raw?.estimated_band || ""), String(raw?.level_assessment || ""));
  let levelAssessment = stripNumericScores(String(raw?.level_assessment || ""));
  if (finalScore < roundedScore) {
    // Đồng bộ lại nhãn đánh giá khi trần điểm kéo bài từ Đạt B1/B2 xuống đúng mức thực tế
    if (finalScore <= 3.5 && /đạt\s*b1|đạt\s*b2|đạt\s*c1|xấp\s*xỉ/i.test(levelAssessment)) {
      levelAssessment =
        mismatchCount >= 1
          ? "Chưa đạt B1 (nói lạc đề hoặc chưa giải quyết được yêu cầu tình huống)"
          : "Chưa đạt B1 (bài nói còn ngắn hoặc thiếu yêu cầu trọng tâm)";
    } else if (finalScore < 6.0 && /đạt\s*b2|đạt\s*c1/i.test(levelAssessment)) {
      levelAssessment = finalBand;
    }
  }

  return {
    part: partNum,
    skipped: false,
    recognized_transcript: recognizedTranscript,
    internal_score: finalScore,
    level_assessment: levelAssessment,
    estimated_band: finalBand,
    overall_comment: stripNumericScores(String(raw?.overall_comment || "")),
    criteria: {
      pronunciation_intonation: stripNumericScores(String(critObj?.pronunciation_intonation || "")),
      grammar: stripNumericScores(String(critObj?.grammar || "")),
      vocabulary_vietlish: stripNumericScores(String(critObj?.vocabulary_vietlish || "")),
      coherence_logic: stripNumericScores(String(critObj?.coherence_logic || ""))
    },
    pronunciation_fixes: pronFixes,
    language_corrections: langCorrections,
    sentence_reviews: sentenceReviews,
    prompt_checklist: promptChecklist,
    idea_expansions: ideaExpansions,
    natural_spoken_version: String(raw?.natural_spoken_version || "").trim(),
    ...(raw?._meta && typeof raw._meta === "object" ? { _meta: raw._meta } : {})
  };
}

function buildSkippedPartReview(partNum: 1 | 2 | 3) {
  return {
    part: partNum,
    skipped: true,
    recognized_transcript: "",
    internal_score: 0,
    level_assessment: "Chưa có bản ghi âm",
    estimated_band: "Chưa đạt B1",
    overall_comment: `Bạn chưa ghi âm hoặc chưa nộp tệp âm thanh cho Part ${partNum}. Hãy kiểm tra Micro và thu đủ cả 3 phần để đạt điểm tối ưu.`,
    criteria: {
      pronunciation_intonation: "Chưa có dữ liệu âm thanh để đánh giá.",
      grammar: "Chưa có dữ liệu bài nói.",
      vocabulary_vietlish: "Chưa có dữ liệu bài nói.",
      coherence_logic: `Bỏ trống Part ${partNum} sẽ làm giảm đáng kể điểm tổng VSTEP Speaking.`
    },
    pronunciation_fixes: [],
    language_corrections: [],
    sentence_reviews: [],
    prompt_checklist: [],
    idea_expansions: [],
    natural_spoken_version: ""
  };
}

// ============================================================================
// ZERO-COPY RESUMABLE STREAMING: NHẬN DIỆN MAGIC BYTES (32B) + UPLOAD CHUẨN
// RESUMABLE PROTOCOL SANG GEMINI FILES API (0 MB RAM BUFFER)
// Khắc phục triệt để lỗi Safari/iPhone xuất MP4 gắn đuôi .webm và tương thích
// chuẩn 100% với giao thức Resumable Upload chính thức của Google Gemini API.
// ============================================================================
async function probeAudioMimeAndSize(
  signedAudioUrl: string,
  audioPath: string
): Promise<{ ok: true; mimeType: string; totalBytes: number | null } | { ok: false; status: number; error: string }> {
  try {
    const probeRes = await fetch(signedAudioUrl, {
      headers: { Range: "bytes=0-31" },
      signal: AbortSignal.timeout(12000)
    });

    if (!probeRes.ok && probeRes.status !== 206) {
      return {
        ok: false,
        status: probeRes.status || 404,
        error: `Không tải được file ghi âm từ Storage (HTTP ${probeRes.status}).`
      };
    }

    const totalFromRange = parseTotalSizeFromContentRange(probeRes.headers.get("content-range"));
    const lenHdr = probeRes.headers.get("content-length");
    const totalBytes =
      totalFromRange ||
      (probeRes.status === 200 && lenHdr && Number(lenHdr) > 0 ? Number(lenHdr) : null);

    let headBytes = new Uint8Array(0);
    if (probeRes.body) {
      const reader = probeRes.body.getReader();
      const collected: number[] = [];
      try {
        while (collected.length < 32) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          for (let i = 0; i < value.length && collected.length < 32; i++) {
            collected.push(value[i]);
          }
        }
      } finally {
        try {
          await reader.cancel();
        } catch (_e) {}
      }
      headBytes = new Uint8Array(collected);
    }

    if (totalBytes !== null && totalBytes < 200) {
      return { ok: false, status: 400, error: "File ghi âm rỗng hoặc quá ngắn (< 200 bytes)." };
    }

    const sniffed = sniffAudioMimeFromMagicBytes(headBytes);
    const mimeType = sniffed || resolveAudioMimeFromMeta(probeRes.headers.get("content-type"), audioPath);
    return { ok: true, mimeType, totalBytes };
  } catch (err) {
    // Nếu probe Range gặp sự cố mạng tạm thời, vẫn cho phép fallback ở bước download chính
    return {
      ok: true,
      mimeType: resolveAudioMimeFromMeta(null, audioPath),
      totalBytes: null
    };
  }
}

async function streamStorageUrlToGeminiFilesApi(
  geminiApiKey: string,
  signedAudioUrl: string,
  audioPath: string
): Promise<
  | { ok: true; fileUri: string; fileName: string; mimeType: string; sizeBytes: number }
  | { ok: false; status: number; error: string }
> {
  // Bước 0: Đọc đúng 32 byte đầu để nhận diện đúng định dạng thật (MP4/WebM/OGG/WAV/MP3)
  const probe = await probeAudioMimeAndSize(signedAudioUrl, audioPath);
  if (!probe.ok) return probe;

  const detectedMime = probe.mimeType;

  // Bước A: Khởi tạo phiên Resumable Upload chính thức của Gemini Files API trước khi mở stream tải
  const displayName = String(audioPath.split("/").pop() || "speaking_audio").slice(0, 80);
  const startHeaders: Record<string, string> = {
    "X-Goog-Upload-Protocol": "resumable",
    "X-Goog-Upload-Command": "start",
    "X-Goog-Upload-Header-Content-Type": detectedMime,
    "Content-Type": "application/json"
  };
  if (probe.totalBytes && probe.totalBytes > 0) {
    startHeaders["X-Goog-Upload-Header-Content-Length"] = String(probe.totalBytes);
  }

  const startRes = await fetch(
    `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${encodeURIComponent(geminiApiKey)}`,
    {
      method: "POST",
      headers: startHeaders,
      body: JSON.stringify({ file: { display_name: displayName } }),
      signal: AbortSignal.timeout(15000)
    }
  );

  if (!startRes.ok) {
    const errText = await startRes.text().catch(() => "");
    return {
      ok: false,
      status: startRes.status,
      error: `Gemini Files Start lỗi (${startRes.status}): ${errText.slice(0, 180)}`
    };
  }

  const uploadUrl = startRes.headers.get("x-goog-upload-url") || "";
  if (!uploadUrl) {
    return { ok: false, status: 500, error: "Gemini Files API không trả về x-goog-upload-url." };
  }

  // Bước B: Mở stream tải từ Supabase Storage và pipe thẳng (zero-copy, 0 MB RAM) lên uploadUrl
  let dlRes: Response;
  try {
    dlRes = await fetch(signedAudioUrl, { signal: AbortSignal.timeout(20000) });
  } catch (err) {
    return {
      ok: false,
      status: 504,
      error: `Quá thời gian tải file ghi âm từ Storage (timeout): ${err instanceof Error ? err.message : ""}`
    };
  }
  if (!dlRes.ok || !dlRes.body) {
    return {
      ok: false,
      status: dlRes.status || 404,
      error: `Không tải được file ghi âm từ Storage (HTTP ${dlRes.status}).`
    };
  }

  const contentLengthHdr = dlRes.headers.get("content-length");
  const totalBytes =
    (contentLengthHdr && Number(contentLengthHdr) > 0 ? Number(contentLengthHdr) : null) || probe.totalBytes;

  if (totalBytes !== null && totalBytes < 200) {
    try {
      await dlRes.body.cancel();
    } catch (_e) {}
    return { ok: false, status: 400, error: "File ghi âm rỗng hoặc quá ngắn (< 200 bytes)." };
  }

  const uploadHeaders: Record<string, string> = {
    "X-Goog-Upload-Offset": "0",
    "X-Goog-Upload-Command": "upload, finalize"
  };
  if (totalBytes && totalBytes > 0) {
    uploadHeaders["Content-Length"] = String(totalBytes);
  }

  let upRes: Response;
  try {
    upRes = await fetch(uploadUrl, {
      method: "POST",
      headers: uploadHeaders,
      body: dlRes.body,
      signal: AbortSignal.timeout(25000)
    });
  } catch (err) {
    return {
      ok: false,
      status: 504,
      error: `Quá thời gian đẩy file ghi âm sang Gemini Files (timeout): ${err instanceof Error ? err.message : ""}`
    };
  }

  if (!upRes.ok) {
    const errText = await upRes.text().catch(() => "");
    return {
      ok: false,
      status: upRes.status,
      error: `Gemini Files Upload lỗi (${upRes.status}): ${errText.slice(0, 180)}`
    };
  }

  const upJson = await upRes.json().catch(() => ({}));
  const fileObj = upJson?.file || upJson || {};
  const fileUri = String(fileObj.uri || "");
  const fileName = String(fileObj.name || "");
  const storedMime = String(fileObj.mimeType || detectedMime);
  const storedBytes = Number(fileObj.sizeBytes || totalBytes || 0);
  let state = String(fileObj.state || "ACTIVE").toUpperCase();

  if (!fileUri) {
    return { ok: false, status: 500, error: "Gemini Files API không trả về fileUri." };
  }

  if (state !== "ACTIVE" && fileName) {
    for (let i = 0; i < 5; i++) {
      await new Promise(r => setTimeout(r, 1000));
      const checkRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/${fileName}?key=${encodeURIComponent(geminiApiKey)}`,
        { signal: AbortSignal.timeout(5000) }
      );
      if (checkRes.ok) {
        const checkJson = await checkRes.json().catch(() => ({}));
        state = String(checkJson?.state || "").toUpperCase();
        if (state === "ACTIVE") break;
        if (state === "FAILED") {
          return { ok: false, status: 400, error: "Gemini không giải mã được tệp âm thanh này." };
        }
      }
    }
  }

  return { ok: true, fileUri, fileName, mimeType: storedMime, sizeBytes: storedBytes };
}

async function deleteGeminiFileBestEffort(geminiApiKey: string, fileName: string) {
  if (!fileName) return;
  try {
    await fetch(
      `https://generativelanguage.googleapis.com/v1beta/${fileName}?key=${encodeURIComponent(geminiApiKey)}`,
      { method: "DELETE", signal: AbortSignal.timeout(4000) }
    );
  } catch (_e) {}
}

function parseGeminiApiKeys(): string[] {
  const rawSources = [
    Deno.env.get("GEMINI_API_KEY") || "",
    Deno.env.get("GEMINI_API_KEYS") || "",
    Deno.env.get("GEMINI_API_KEY_2") || "",
    Deno.env.get("GEMINI_API_KEY_3") || "",
    Deno.env.get("GEMINI_API_KEY_4") || "",
    Deno.env.get("GEMINI_API_KEY_5") || ""
  ];
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const src of rawSources) {
    src
      .split(/[\s,;]+/)
      .map(s => s.trim())
      .filter(Boolean)
      .forEach(k => {
        if (!seen.has(k)) {
          seen.add(k);
          keys.push(k);
        }
      });
  }
  if (keys.length <= 1) return keys;
  // Xoay điểm bắt đầu ngẫu nhiên để phân bổ đều hạn mức giữa các key miễn phí
  const offset = Math.floor(Math.random() * keys.length);
  return [...keys.slice(offset), ...keys.slice(0, offset)];
}

function parseGroqApiKeys(): string[] {
  const rawSources = [
    Deno.env.get("GROQ_API_KEY") || "",
    Deno.env.get("GROQ_API_KEYS") || "",
    Deno.env.get("GROQ_API_KEY_2") || "",
    Deno.env.get("GROQ_API_KEY_3") || ""
  ];
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const src of rawSources) {
    src
      .split(/[\s,;]+/)
      .map(s => s.trim())
      .filter(Boolean)
      .forEach(k => {
        if (!seen.has(k)) {
          seen.add(k);
          keys.push(k);
        }
      });
  }
  if (keys.length <= 1) return keys;
  const offset = Math.floor(Math.random() * keys.length);
  return [...keys.slice(offset), ...keys.slice(0, offset)];
}

function parseDeepgramApiKeys(): string[] {
  const rawSources = [
    Deno.env.get("DEEPGRAM_API_KEY") || "",
    Deno.env.get("DEEPGRAM_API_KEYS") || "",
    Deno.env.get("DEEPGRAM_API_KEY_2") || "",
    Deno.env.get("DEEPGRAM_API_KEY_3") || ""
  ];
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const src of rawSources) {
    src
      .split(/[\s,;]+/)
      .map(s => s.trim())
      .filter(Boolean)
      .forEach(k => {
        if (!seen.has(k)) {
          seen.add(k);
          keys.push(k);
        }
      });
  }
  if (keys.length <= 1) return keys;
  const offset = Math.floor(Math.random() * keys.length);
  return [...keys.slice(offset), ...keys.slice(0, offset)];
}

function parseOpenRouterApiKeys(): string[] {
  const rawSources = [
    Deno.env.get("OPENROUTER_API_KEY") || "",
    Deno.env.get("OPENROUTER_API_KEYS") || "",
    Deno.env.get("OPENROUTER_API_KEY_2") || "",
    Deno.env.get("OPENROUTER_API_KEY_3") || ""
  ];
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const src of rawSources) {
    src
      .split(/[\s,;]+/)
      .map(s => s.trim())
      .filter(Boolean)
      .forEach(k => {
        if (!seen.has(k)) {
          seen.add(k);
          keys.push(k);
        }
      });
  }
  if (keys.length <= 1) return keys;
  const offset = Math.floor(Math.random() * keys.length);
  return [...keys.slice(offset), ...keys.slice(0, offset)];
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let bin = "";
    for (let j = 0; j < sub.length; j++) {
      bin += String.fromCharCode(sub[j]);
    }
    parts.push(bin);
  }
  return btoa(parts.join(""));
}

function pickOpenRouterAudioFormat(mimeType: string): string {
  const m = String(mimeType || "").toLowerCase();
  if (m.includes("mp4") || m.includes("m4a")) return "m4a";
  if (m.includes("ogg")) return "ogg";
  if (m.includes("wav")) return "wav";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  if (m.includes("flac")) return "flac";
  return "webm";
}

async function callOpenRouterAudioGrade(params: {
  openRouterApiKeys: string[];
  signedAudioUrl: string;
  audioPath: string;
  promptText: string;
  savedTranscript: string;
  savedStep1Model: string;
  overrideTranscript?: string;
  buildGradingPrompt: (verifiedTranscript: string, transcriptLocked: boolean, textOnlyOverride: boolean) => string;
}): Promise<
  | { ok: true; parsed: Record<string, unknown> }
  | { ok: false; status: number; error: string }
> {
  if (!params.openRouterApiKeys || params.openRouterApiKeys.length === 0) {
    return { ok: false, status: 500, error: "Chưa cấu hình OPENROUTER_API_KEY." };
  }

  const customModel = (Deno.env.get("OPENROUTER_MODEL") || "").trim();
  const models = Array.from(
    new Set([customModel, "google/gemini-2.5-flash", "google/gemini-2.5-flash-lite"].filter(Boolean))
  );

  const startedAt = Date.now();
  // Khóa trần tổng 115 giây (thấp hơn hẳn mức 150s Wall-Clock của Supabase Free để TUYỆT ĐỐI không bị ngắt 546):
  // - Dành tối đa 82s đầu cho Whisper + xoay vòng Gemini chính chủ
  // - Luôn giữ lại tối thiểu ~33s cuối cho dự phòng Groq (chạy 3-8s là xong!)
  const totalDeadlineMs = startedAt + 115000;
  const geminiDeadlineMs = startedAt + 82000;

  const cleanOverride = String(params.overrideTranscript || "").replace(/\s{2,}/g, " ").trim();
  const isTextOnlyOverride = Boolean(cleanOverride && countRealWords(cleanOverride) >= 2);

  // Tải file audio (giới hạn an toàn <= 12MB) để đính kèm input_audio base64 cho Gemini qua OpenRouter
  let audioBase64 = "";
  let audioFormat = "webm";
  let audioMime = "audio/webm";
  let audioBytes = 0;

  if (!isTextOnlyOverride && params.signedAudioUrl) {
    try {
      const audioRes = await fetch(params.signedAudioUrl, { signal: AbortSignal.timeout(30000) });
      if (audioRes.ok) {
        const buf = new Uint8Array(await audioRes.arrayBuffer());
        audioBytes = buf.byteLength;
        if (audioBytes > 0 && audioBytes <= 12 * 1024 * 1024) {
          const sniffed = sniffAudioMimeFromMagicBytes(buf);
          audioMime = sniffed || resolveAudioMimeFromMeta(audioRes.headers.get("content-type"), params.audioPath);
          audioFormat = pickOpenRouterAudioFormat(audioMime);
          audioBase64 = uint8ArrayToBase64(buf);
        }
      }
    } catch (_e) {
      // Nếu không tải được audio, vẫn có thể chấm dựa trên savedTranscript nếu có
    }
  }

  const callOpenRouterChat = async (
    apiKey: string,
    contentParts: Array<Record<string, unknown>>,
    expectJson: boolean,
    temperature: number,
    reasoningMaxTokens: number
  ): Promise<
    | { ok: true; rawText: string; modelUsed: string }
    | { ok: false; status: number; error: string }
  > => {
    const errors: Array<{ model: string; status: number; detail: string }> = [];
    for (const modelName of models) {
      const payload: Record<string, unknown> = {
        model: modelName,
        temperature,
        max_tokens: expectJson ? 8192 : 2048,
        messages: [{ role: "user", content: contentParts }]
      };
      if (expectJson) {
        payload.response_format = { type: "json_object" };
      }
      if (reasoningMaxTokens >= 0) {
        payload.reasoning = { max_tokens: reasoningMaxTokens };
      }

      let res: Response;
      try {
        res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "HTTP-Referer": "https://englishwithmsnguyet-dev.github.io",
            "X-Title": "VSTEP Speaking Mock Tests"
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(65000)
        });
        if (!res.ok && res.status === 400 && (payload.reasoning !== undefined || payload.response_format !== undefined)) {
          const retryPayload: Record<string, unknown> = {
            model: modelName,
            temperature,
            max_tokens: expectJson ? 8192 : 2048,
            messages: [{ role: "user", content: contentParts }]
          };
          res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${apiKey}`,
              "Content-Type": "application/json",
              "HTTP-Referer": "https://englishwithmsnguyet-dev.github.io",
              "X-Title": "VSTEP Speaking Mock Tests"
            },
            body: JSON.stringify(retryPayload),
            signal: AbortSignal.timeout(65000)
          });
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        errors.push({ model: modelName, status: 504, detail: msg.slice(0, 120) });
        continue;
      }

      if (res.ok) {
        const data = await res.json();
        const content = data?.choices?.[0]?.message?.content;
        const rawText = Array.isArray(content)
          ? content.map((c: Record<string, unknown>) => String(c?.text || "")).join("").trim()
          : String(content || "").trim();
        if (rawText) {
          return { ok: true, rawText, modelUsed: modelName };
        }
        errors.push({ model: modelName, status: 502, detail: "Empty response from OpenRouter" });
        continue;
      }

      const errTxt = (await res.text().catch(() => "")).slice(0, 180);
      errors.push({ model: modelName, status: res.status, detail: errTxt });
      if (res.status === 401 || res.status === 402 || res.status === 403) break;
    }

    const primary = errors[0] || { model: models[0], status: 500, detail: "OpenRouter error" };
    return {
      ok: false,
      status: primary.status,
      error: `OpenRouter API lỗi (${primary.status}): ${primary.detail}`
    };
  };

  let lastErr: { ok: false; status: number; error: string } = {
    ok: false,
    status: 500,
    error: "OpenRouter không phản hồi."
  };

  for (const apiKey of params.openRouterApiKeys.slice(0, 3)) {
    let transcript = isTextOnlyOverride ? cleanOverride : String(params.savedTranscript || "").trim();
    let step1Model = isTextOnlyOverride ? "teacher:override" : String(params.savedStep1Model || "").trim();

    // Bước 1: nếu chưa có bản chép lời hợp lệ và có audio -> nhờ Gemini trên OpenRouter nghe chép nguyên văn
    if (countRealWords(transcript) < 2 && audioBase64) {
      const topicHintEn = extractEnglishPromptHints(params.promptText);
      const hintBlock = topicHintEn
        ? `EXAM TOPIC CONTEXT (only to recognize topic words — NEVER invent words the student did not say):\n"""\n${topicHintEn}\n"""\n\n`
        : "";
      const st1Res = await callOpenRouterChat(
        apiKey,
        [
          {
            type: "text",
            text:
              `${hintBlock}You are a verbatim English speech transcriber for a Vietnamese VSTEP test taker. Listen carefully to the ENTIRE audio recording from start to finish and transcribe EVERY English word the speaker actually says, keeping their real grammar mistakes, hesitations, and unfinished sentences intact (do NOT fix or rewrite anything). Output ONLY the plain verbatim transcript text, or literally [SILENT] if there is no audible speech.`
          },
          {
            type: "input_audio",
            input_audio: { data: audioBase64, format: audioFormat }
          }
        ],
        false,
        0.0,
        0
      );
      if (!st1Res.ok) {
        lastErr = st1Res;
        if (st1Res.status === 401 || st1Res.status === 402 || st1Res.status === 403) continue;
        return st1Res;
      }
      const cleaned = st1Res.rawText
        .replace(/<[^>]+>/g, " ")
        .replace(/^["'“]+|["'”]+$/g, "")
        .replace(/\s{2,}/g, " ")
        .trim();
      if (!cleaned || /^\[?(?:SILENT|NO_SPEECH|UNINTELLIGIBLE)\]?$/i.test(cleaned) || countRealWords(cleaned) < 2) {
        return {
          ok: true,
          parsed: {
            recognized_transcript: "",
            internal_score: 0,
            level_assessment: "Bài nói quá nhỏ và hệ thống không nhận diện được",
            estimated_band: "Chưa đạt B1",
            overall_comment:
              "Bài nói quá nhỏ hoặc hầu như không có tiếng nói nên hệ thống không nhận diện được nội dung trong phần này. Bạn hãy kiểm tra lại micro, đặt micro gần miệng hơn, nói to và rõ hơn rồi ghi âm nộp lại nhé!",
            criteria: {
              pronunciation_intonation:
                "Bài nói quá nhỏ và hệ thống không nhận diện được giọng nói để đánh giá phát âm và ngữ điệu.",
              grammar: "Hệ thống không nhận diện được lời nói nên chưa thể đánh giá ngữ pháp.",
              vocabulary_vietlish: "Hệ thống không nhận diện được lời nói nên chưa thể đánh giá từ vựng.",
              coherence_logic: "Cần thu lại phần này rõ tiếng hơn để Trợ lý Miss Nguyệt có thể chấm đầy đủ."
            },
            pronunciation_fixes: [],
            language_corrections: [],
            idea_expansions: [],
            natural_spoken_version: "",
            _meta: {
              mime_type: audioMime,
              file_bytes: audioBytes,
              model_step1: `openrouter:${st1Res.modelUsed}`,
              model_step2: "silent"
            }
          }
        };
      }
      transcript = cleaned;
      step1Model = `openrouter:${st1Res.modelUsed}`;
    }

    if (countRealWords(transcript) < 2) {
      return {
        ok: false,
        status: 502,
        error: "Không có bản ghi âm hợp lệ hoặc bản chép lời để chấm qua OpenRouter."
      };
    }

    // Bước 2: Chấm điểm + sửa phát âm & ngữ pháp (gửi kèm audio nếu có)
    const gradingPrompt = params.buildGradingPrompt(transcript, isTextOnlyOverride, isTextOnlyOverride || !audioBase64);
    let parsed: Record<string, unknown> | null = null;
    let step2Model = "";
    let lastParseErr = "";

    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0 && params.deadlineMs && params.deadlineMs - Date.now() < 12000) break;
      const promptForAttempt =
        attempt === 0
          ? `${gradingPrompt}\n\nBẮT BUỘC: Trả về ĐÚNG 1 đối tượng JSON hợp lệ theo đúng các khóa đã yêu cầu, không kèm markdown code fence.`
          : `${gradingPrompt}\n\nBẮT BUỘC: Trả về ĐÚNG 1 đối tượng JSON chuẩn RFC 8259, không dấu phẩy thừa, escape dấu ngoặc kép đúng chuẩn.`;
      const parts: Array<Record<string, unknown>> = audioBase64
        ? [
            { type: "text", text: promptForAttempt },
            { type: "input_audio", input_audio: { data: audioBase64, format: audioFormat } }
          ]
        : [{ type: "text", text: promptForAttempt }];

      const st2Res = await callOpenRouterChat(
        apiKey,
        parts,
        true,
        attempt === 0 ? 0.2 : 0.0,
        attempt === 0 ? 128 : 0
      );
      if (!st2Res.ok) {
        lastErr = st2Res;
        break;
      }
      try {
        const candidate = parseModelJson(st2Res.rawText);
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
          parsed = candidate as Record<string, unknown>;
          step2Model = `openrouter:${st2Res.modelUsed}`;
          break;
        }
        lastParseErr = "JSON không đúng định dạng đối tượng.";
      } catch (pe) {
        lastParseErr = pe instanceof Error ? pe.message : String(pe);
      }
    }

    if (parsed) {
      const step2Transcript = String(parsed.recognized_transcript || "").trim();
      const finalTranscript =
        isTextOnlyOverride
          ? transcript
          : countRealWords(step2Transcript) >= Math.max(2, Math.floor(countRealWords(transcript) * 0.9))
            ? step2Transcript
            : transcript;
      parsed.recognized_transcript = finalTranscript;
      parsed._meta = {
        mime_type: audioBase64 ? audioMime : "text/plain",
        file_bytes: audioBytes,
        model_step1: step1Model || step2Model,
        model_step2: step2Model,
        words_step1: countRealWords(transcript),
        words_final: countRealWords(finalTranscript)
      };
      return { ok: true, parsed };
    }
    if (lastParseErr) {
      lastErr = { ok: false, status: 502, error: `OpenRouter trả về JSON chưa hợp lệ (${lastParseErr}).` };
    }
  }

  return lastErr;
}

const DEEPGRAM_STOPWORDS = new Set([
  "the", "and", "for", "you", "your", "are", "with", "that", "this", "have", "from", "about",
  "what", "which", "where", "when", "why", "how", "would", "could", "should", "part", "topic",
  "question", "questions", "answer", "speak", "speaking", "minutes", "minute", "seconds",
  "option", "options", "suggested", "choose", "best", "choice", "explain", "reasons", "reason",
  "situation", "discussion", "development", "follow", "statement", "ideas", "idea", "own",
  "talk", "let", "now", "please", "tell", "describe", "think", "like", "prefer", "more", "most",
  "very", "some", "many", "much", "other", "there", "their", "they", "them", "then", "than",
  "into", "over", "also", "just", "only", "will", "can", "may", "might", "does", "did", "was",
  "were", "been", "being", "has", "had", "not", "but", "out", "all", "any", "one", "two",
  "three", "four", "five", "first", "second", "third", "give", "make", "take", "use", "using",
  "people", "person", "thing", "things", "something", "anything", "because", "really", "often"
]);

function extractDeepgramKeyterms(promptText: string): string[] {
  const enHint = extractEnglishPromptHints(promptText);
  if (!enHint) return [];
  const rawTokens = enHint
    .replace(/[^A-Za-z\s-]/g, " ")
    .split(/\s+/)
    .map(w => w.replace(/^-+|-+$/g, "").trim())
    .filter(w => w.length >= 3 && w.length <= 24);

  const terms: string[] = [];
  const seen = new Set<string>();
  for (const w of rawTokens) {
    const low = w.toLowerCase();
    if (DEEPGRAM_STOPWORDS.has(low)) continue;
    if (!/^[A-Za-z][A-Za-z-]{1,23}$/.test(w)) continue;
    if (seen.has(low)) continue;
    seen.add(low);
    terms.push(low);
    if (terms.length >= 15) break;
  }
  return terms;
}

async function transcribeWithDeepgramNova3(params: {
  deepgramApiKeys: string[];
  signedAudioUrl: string;
  promptText: string;
}): Promise<
  | { ok: true; transcript: string; isSilent: boolean; modelUsed: string }
  | { ok: false; error: string }
> {
  if (!params.deepgramApiKeys || params.deepgramApiKeys.length === 0) {
    return { ok: false, error: "Chưa cấu hình DEEPGRAM_API_KEY." };
  }

  const keyterms = extractDeepgramKeyterms(params.promptText);
  let lastErr = "Deepgram Nova-3 không phản hồi.";

  for (const apiKey of params.deepgramApiKeys.slice(0, 3)) {
    const runCall = async (dgModel: string, includeKeyterms: boolean) => {
      const qs = new URLSearchParams({
        model: dgModel,
        language: "en",
        smart_format: "true",
        punctuate: "true",
        filler_words: "false"
      });
      if (includeKeyterms && keyterms.length > 0 && dgModel === "nova-3") {
        for (const kt of keyterms) {
          qs.append("keyterm", kt);
        }
      }
      return await fetch(`https://api.deepgram.com/v1/listen?${qs.toString()}`, {
        method: "POST",
        headers: {
          Authorization: `Token ${apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ url: params.signedAudioUrl }),
        signal: AbortSignal.timeout(35000)
      });
    };

    try {
      let usedModel = "nova-3";
      let res = await runCall("nova-3", true);
      // Nếu Deepgram từ chối tham số keyterm (HTTP 400), tự động gọi lại không kèm keyterm
      if (!res.ok && res.status === 400 && keyterms.length > 0) {
        res = await runCall("nova-3", false);
      }
      // Dự phòng sang nova-2 nếu nova-3 chưa mở trên project
      if (!res.ok && (res.status === 400 || res.status === 403 || res.status === 404)) {
        usedModel = "nova-2";
        res = await runCall("nova-2", false);
      }

      if (!res.ok) {
        const errTxt = (await res.text().catch(() => "")).slice(0, 140);
        lastErr = `DG(${res.status}): ${errTxt}`;
        continue;
      }

      const data = await res.json().catch(() => ({}));
      const rawTranscript = String(
        data?.results?.channels?.[0]?.alternatives?.[0]?.transcript || ""
      )
        .replace(/<[^>]+>/g, " ")
        .replace(/\s{2,}/g, " ")
        .trim();

      const cleanTranscript = WHISPER_SILENCE_HALLUCINATIONS.some(rx => rx.test(rawTranscript))
        ? ""
        : rawTranscript;
      const wordCount = countRealWords(cleanTranscript);
      const isSilent = wordCount < 2 || isRepetitionLoopHallucination(cleanTranscript);

      return {
        ok: true,
        transcript: isSilent ? "" : cleanTranscript,
        isSilent,
        modelUsed: `deepgram:${usedModel}`
      };
    } catch (err) {
      lastErr = err instanceof Error ? err.message : "Lỗi kết nối Deepgram.";
    }
  }

  return { ok: false, error: lastErr };
}

function extractEnglishPromptHints(promptText: string): string {
  // Bỏ phần dịch tiếng Việt trong ngoặc (...) và lọc ký tự có dấu tiếng Việt để tránh làm nhiễu bộ giải mã tiếng Anh
  const withoutViParens = String(promptText || "").replace(/\([^)]*[À-ỹ][^)]*\)/g, " ");
  const asciiOnly = withoutViParens
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return asciiOnly.slice(0, 700);
}

function buildWhisperTopicHint(promptText: string): string {
  const clean = extractEnglishPromptHints(promptText);
  if (!clean) {
    return "VSTEP English speaking test by a Vietnamese student. Natural spoken English with hesitations.";
  }
  return `VSTEP English speaking exam. Topic: ${clean}`;
}

function countRealWords(text: string): number {
  return String(text || "")
    .replace(/\[\.\.\.\]/g, " ")
    .replace(/[^a-zA-ZÀ-ỹ0-9'\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean).length;
}

function isRepetitionLoopHallucination(text: string): boolean {
  const tokens = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9'\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length < 24) return false;
  // Phát hiện lỗi lặp vô hạn cùng 1 cụm 3-gram quá nhiều lần
  const counts = new Map<string, number>();
  let maxFreq = 0;
  for (let i = 0; i <= tokens.length - 3; i++) {
    const gram = `${tokens[i]} ${tokens[i + 1]} ${tokens[i + 2]}`;
    const c = (counts.get(gram) || 0) + 1;
    counts.set(gram, c);
    if (c > maxFreq) maxFreq = c;
  }
  return maxFreq >= Math.max(7, Math.floor(tokens.length / 8));
}

const WHISPER_SILENCE_HALLUCINATIONS = [
  /^thank you(?: very much)?(?: for watching| for listening)?[.!?\s]*$/i,
  /^thanks for watching[.!?\s]*$/i,
  /^please subscribe[.!?\s]*$/i,
  /support us on (?:twitter|facebook|instagram|youtube|patreon)/i,
  /(?:twitter|facebook|instagram).*(?:twitter|facebook|instagram)/i,
  /please (?:like|share|subscribe|follow)/i,
  /\bas an egb\b|\bhaving an egb\b/i,
  /\bi'?m (?:just )?going to go (?:ahead and )?start the recording\b/i,
  /\bstart the recording\b/i,
  /\bi'?m just going to go to the next one\b/i,
  /^subtitles? by.*$/i,
  /^amara\.org.*$/i,
  /^mbc\b.*$/i,
  /^you[.!?\s]*$/i,
  /^bye[.!?\s]*$/i
];

function formatSecMmSs(sec: number): string {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

async function transcribeWithGroqWhisper(params: {
  groqApiKeys: string[];
  signedAudioUrl: string;
  promptText?: string;
}): Promise<
  | { ok: true; transcript: string; timestampedDraft: string; isSilent: boolean; modelUsed: string }
  | { ok: false; error: string }
> {
  if (!params.groqApiKeys || params.groqApiKeys.length === 0) {
    return { ok: false, error: "Chưa cấu hình GROQ_API_KEY." };
  }

  const whisperModels = ["whisper-large-v3", "whisper-large-v3-turbo"];
  const shortTopicTerms = extractDeepgramKeyterms(String(params.promptText || "")).slice(0, 6);
  let lastErr = "Groq Whisper không phản hồi.";

  for (const apiKey of params.groqApiKeys.slice(0, 3)) {
    for (const modelName of whisperModels) {
      try {
        // Chỉ gửi tối đa 6 từ khóa chủ đề ngắn (KHÔNG gửi nguyên câu đề bài) để Whisper không bịa
        // nhầm "green tea" thành "coffee machine", đồng thời tránh lặp lại câu đề trong khoảng lặng.
        const form = new FormData();
        form.append("model", modelName);
        form.append("url", params.signedAudioUrl);
        form.append("language", "en");
        if (shortTopicTerms.length > 0) {
          form.append("prompt", `VSTEP Speaking keywords: ${shortTopicTerms.join(", ")}.`);
        }
        form.append("response_format", "verbose_json");
        form.append("temperature", "0");

        const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}` },
          body: form,
          signal: AbortSignal.timeout(22000)
        });

        if (!res.ok) {
          const errTxt = (await res.text().catch(() => "")).slice(0, 160);
          lastErr = `Groq ${modelName} (${res.status}): ${errTxt}`;
          if (res.status === 401 || res.status === 403) break;
          continue;
        }

        const data = await res.json().catch(() => ({}));
        const segments = Array.isArray(data?.segments) ? data.segments : [];
        let cleanText = "";
        let timestampedDraft = "";

        if (segments.length > 0) {
          const kept: string[] = [];
          const keptTimed: string[] = [];
          for (const seg of segments) {
            const segText = String(seg?.text || "").trim();
            if (!segText) continue;
            const noSpeech = Number(seg?.no_speech_prob ?? 0);
            const avgLogProb = Number(seg?.avg_logprob ?? 0);
            const compRatio = Number(seg?.compression_ratio ?? 1);
            const isKnownPhantom = WHISPER_SILENCE_HALLUCINATIONS.some(rx => rx.test(segText));
            if (isKnownPhantom) continue;
            // Chặn các đoạn Whisper bịa chữ trong khoảng im lặng / tiếng ồn lớp học / lặp vô hạn (vd "start the recording")
            if (noSpeech > 0.58) continue;
            if (compRatio > 2.2) continue;
            if (avgLogProb < -1.2 && noSpeech > 0.35) continue;
            kept.push(segText);
            const tStart = formatSecMmSs(Number(seg?.start ?? 0));
            const tEnd = formatSecMmSs(Number(seg?.end ?? 0));
            keptTimed.push(`[${tStart}-${tEnd}] ${segText}`);
          }
          cleanText = kept.join(" ").replace(/\s{2,}/g, " ").trim();
          timestampedDraft = keptTimed.join("\n").trim();
        } else {
          const raw = String(data?.text || "").replace(/\s{2,}/g, " ").trim();
          cleanText = WHISPER_SILENCE_HALLUCINATIONS.some(rx => rx.test(raw)) ? "" : raw;
          timestampedDraft = cleanText;
        }

        const wordCount = countRealWords(cleanText);
        const isSilent = wordCount < 2 || WHISPER_SILENCE_HALLUCINATIONS.some(rx => rx.test(cleanText));

        return {
          ok: true,
          transcript: isSilent ? "" : cleanText,
          timestampedDraft: isSilent ? "" : timestampedDraft,
          isSilent,
          modelUsed: `groq:${modelName}`
        };
      } catch (err) {
        lastErr = err instanceof Error ? err.message : "Lỗi kết nối Groq Whisper.";
      }
    }
  }

  return { ok: false, error: lastErr };
}

async function discoverGroqChatModels(apiKey: string): Promise<string[]> {
  const defaultModels = [
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
    "qwen/qwen3-32b",
    "llama-3.3-70b-versatile",
    "llama-3.1-8b-instant"
  ];
  try {
    const res = await fetch("https://api.groq.com/openai/v1/models", {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) return defaultModels;
    const data = await res.json().catch(() => ({}));
    const rawList = Array.isArray(data?.data) ? data.data : [];
    const activeIds = rawList
      .filter((m: Record<string, unknown>) => m && m.active !== false && typeof m.id === "string")
      .map((m: Record<string, unknown>) => String(m.id).trim())
      .filter(
        (id: string) =>
          Boolean(id) &&
          !/(?:whisper|tts|orpheus|guard|safeguard|playai|allam|compound|speech|audio|embed)/i.test(id)
      );
    if (activeIds.length === 0) return defaultModels;

    const scoreModel = (id: string): number => {
      const low = id.toLowerCase();
      if (low === "openai/gpt-oss-120b") return 100;
      if (low === "llama-3.3-70b-versatile") return 95;
      if (low.includes("llama-4-maverick")) return 92;
      if (low.includes("llama-4-scout")) return 90;
      if (low === "openai/gpt-oss-20b") return 88;
      if (low === "qwen/qwen3-32b") return 85;
      if (low.includes("kimi")) return 82;
      if (low.includes("70b") || low.includes("120b")) return 80;
      if (low === "llama-3.1-8b-instant") return 75;
      if (low.includes("qwen") || low.includes("llama")) return 70;
      return 50;
    };

    const sorted = Array.from(new Set<string>(activeIds)).sort((a, b) => scoreModel(b) - scoreModel(a));
    return sorted.slice(0, 3);
  } catch (_err) {
    return defaultModels;
  }
}

async function callGroqChatJsonGrade(params: {
  groqApiKeys: string[];
  promptText: string;
  deadlineMs?: number;
}): Promise<
  | { ok: true; parsed: Record<string, unknown>; modelUsed: string }
  | { ok: false; status: number; error: string }
> {
  if (!params.groqApiKeys || params.groqApiKeys.length === 0) {
    return { ok: false, status: 500, error: "Chưa cấu hình GROQ_API_KEY." };
  }

  let lastStatus = 502;
  let lastErr = "Groq LLM không phản hồi.";
  const modelErrs: string[] = [];

  for (const apiKey of params.groqApiKeys.slice(0, 2)) {
    if (params.deadlineMs && params.deadlineMs - Date.now() < 6000) break;
    const groqTextModels = await discoverGroqChatModels(apiKey);
    for (const modelName of groqTextModels) {
      if (params.deadlineMs && params.deadlineMs - Date.now() < 6000) break;
      const isGptOss = /gpt-oss/i.test(modelName);
      const isQwen3 = /qwen3/i.test(modelName);

      for (let attempt = 0; attempt < 2; attempt++) {
        const remMs = params.deadlineMs ? params.deadlineMs - Date.now() : 24000;
        if (remMs < 6000) break;
        const reqTimeoutMs = Math.min(24000, Math.max(6000, remMs));
        try {
          const promptForAttempt =
            attempt === 0
              ? params.promptText
              : `${params.promptText}\n\nLƯU Ý BẮT BUỘC: Trả về ĐÚNG 1 đối tượng JSON chuẩn RFC 8259, đầy đủ mọi trường theo cấu trúc trên, không bọc markdown.`;

          const buildPayload = (useJsonFormat: boolean, useReasoningOpt: boolean) => {
            const bodyObj: Record<string, unknown> = {
              model: modelName,
              messages: [
                {
                  role: "system",
                  content:
                    "You are a VSTEP English Speaking examiner for Vietnamese students. Respond strictly with ONE valid RFC 8259 JSON object matching every required field, with no markdown code fences or extra text."
                },
                {
                  role: "user",
                  content: promptForAttempt
                }
              ],
              temperature: attempt === 0 ? 0.2 : 0.0,
              max_completion_tokens: 4500
            };
            if (useJsonFormat) {
              bodyObj.response_format = { type: "json_object" };
            }
            if (useReasoningOpt) {
              if (isGptOss) bodyObj.reasoning_effort = "low";
              else if (isQwen3) bodyObj.reasoning_effort = "none";
            }
            return bodyObj;
          };

          let res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify(buildPayload(true, true)),
            signal: AbortSignal.timeout(reqTimeoutMs)
          });

          // Nếu model từ chối response_format hoặc reasoning_effort (HTTP 400), thử lại payload thuần JSON qua prompt
          if (!res.ok && res.status === 400 && (!params.deadlineMs || params.deadlineMs - Date.now() >= 6000)) {
            const retryTimeoutMs = params.deadlineMs
              ? Math.min(20000, Math.max(6000, params.deadlineMs - Date.now()))
              : 20000;
            res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json"
              },
              body: JSON.stringify(buildPayload(false, false)),
              signal: AbortSignal.timeout(retryTimeoutMs)
            });
          }

          if (!res.ok) {
            lastStatus = res.status;
            const errTxt = (await res.text().catch(() => "")).slice(0, 140);
            lastErr = `Groq ${modelName} (${res.status}): ${errTxt}`;
            modelErrs.push(`${modelName}(${res.status})`);
            // 401/403 -> key hỏng, đổi key; 413/429/400/404 -> thử model tiếp theo
            break;
          }

          const data = await res.json().catch(() => ({}));
          const rawContent = String(data?.choices?.[0]?.message?.content || "").trim();
          const candidate = parseModelJson(rawContent);
          if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
            return {
              ok: true,
              parsed: candidate as Record<string, unknown>,
              modelUsed: `groq:${modelName}`
            };
          }
          lastErr = `Groq ${modelName} trả về JSON không hợp lệ.`;
          modelErrs.push(`${modelName}(bad_json)`);
        } catch (err) {
          lastStatus = 502;
          const msg = err instanceof Error ? err.message : "Lỗi kết nối Groq LLM.";
          lastErr = `Groq ${modelName}: ${msg}`;
          modelErrs.push(`${modelName}(err)`);
        }
      }
      if (lastStatus === 401 || lastStatus === 403) break;
    }
  }

  const summary = modelErrs.length > 1 ? ` [đã thử: ${modelErrs.slice(0, 5).join(", ")}]` : "";
  return { ok: false, status: lastStatus, error: `${lastErr}${summary}` };
}

async function callGeminiAudioGradeWithSingleKey(params: {
  geminiApiKey: string;
  deepgramApiKeys: string[];
  groqApiKeys: string[];
  geminiModel: string;
  signedAudioUrl: string;
  audioPath: string;
  promptText: string;
  durationSec?: number;
  overrideTranscript?: string;
  deadlineMs?: number;
  precomputedWhisper?:
    | { ok: true; transcript: string; timestampedDraft: string; isSilent: boolean; modelUsed: string }
    | { ok: false; error: string }
    | null;
  buildGradingPrompt: (verifiedTranscript: string, transcriptLocked: boolean, textOnlyOverride: boolean) => string;
}) {
  const cleanOverrideEarly = String(params.overrideTranscript || "").replace(/\s{2,}/g, " ").trim();
  const isTextOnlyOverride = Boolean(cleanOverrideEarly && countRealWords(cleanOverrideEarly) >= 2);

  // Khi Giáo viên chấm theo bản chép đã xác thực (teacher:override), KHÔNG stream file WAV 5-7MB qua Edge Function
  // -> 0 MB RAM, không bao giờ dính lỗi compute resources (WORKER_LIMIT), chấm xong chỉ trong 2-4 giây!
  let uploaded: { ok: true; fileUri: string; fileName: string; mimeType: string; sizeBytes: number } | null = null;
  if (!isTextOnlyOverride) {
    const upRes = await streamStorageUrlToGeminiFilesApi(
      params.geminiApiKey,
      params.signedAudioUrl,
      params.audioPath
    );
    if (!upRes.ok) {
      return upRes;
    }
    uploaded = upRes;
  }

  const RETIRED_MODELS = new Set([
    "gemini-2.0-flash",
    "gemini-2.0-flash-lite",
    "gemini-2.0-flash-exp",
    "gemini-1.5-flash",
    "gemini-1.5-pro",
    "gemini-2.5-pro"
  ]);
  // Chỉ giữ các model có bể hạn mức miễn phí RIÊNG (ưu tiên 2.5-flash & 2.5-flash-lite phản hồi nhanh trước 3-flash-preview)
  const proAudioModels = Array.from(
    new Set([
      "gemini-2.5-flash",
      "gemini-2.5-flash-lite",
      "gemini-3-flash-preview"
    ])
  ).filter(m => Boolean(m) && !RETIRED_MODELS.has(m));

  const fallbackModels = Array.from(
    new Set([
      "gemini-2.5-flash",
      "gemini-2.5-flash-lite",
      "gemini-3-flash-preview",
      "gemini-3.1-flash-lite-preview"
    ])
  ).filter(m => Boolean(m) && !RETIRED_MODELS.has(m));

  let keyQuotaDead = false;
  let lastQuotaError = "";

  const callModel = async (
    parts: Array<Record<string, unknown>>,
    temperature: number,
    expectJson: boolean,
    useSchema = true,
    thinkingBudget: number | null = null,
    modelList: string[] = fallbackModels
  ) => {
    if (keyQuotaDead) {
      return {
        ok: false as const,
        status: 429,
        error: lastQuotaError || "Gemini API lỗi (429): Hết hạn mức miễn phí trên API key này."
      };
    }
    const errors: Array<{ model: string; status: number; detail: string }> = [];
    for (const modelName of modelList) {
      const remMs = params.deadlineMs ? params.deadlineMs - Date.now() : 28000;
      if (remMs < 8000) {
        errors.push({ model: modelName, status: 504, detail: "Hết thời gian chờ an toàn Gemini (chuyển dự phòng)." });
        break;
      }
      const perModelTimeoutMs = Math.min(26000, Math.max(8000, remMs));
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(params.geminiApiKey)}`;
      const genCfg: Record<string, unknown> = {
        temperature,
        maxOutputTokens: 8192
      };
      if (typeof thinkingBudget === "number") {
        // Gemini 3.x dùng thinkingLevel ("LOW") thay vì thinkingBudget để tránh treo suy nghĩ sâu 60s;
        // Gemini 2.5 dùng thinkingBudget gọn (128 hoặc 0).
        if (/^gemini-3/i.test(modelName)) {
          genCfg.thinkingConfig = { thinkingLevel: "LOW" };
        } else {
          const isPro = /(?:2\.5-pro|3-pro|3\.1-pro)/i.test(modelName);
          genCfg.thinkingConfig = { thinkingBudget: isPro ? Math.max(128, thinkingBudget) : Math.max(0, thinkingBudget) };
        }
      }
      if (expectJson) {
        genCfg.responseMimeType = "application/json";
        if (useSchema) {
          genCfg.responseSchema = PART_REVIEW_RESPONSE_SCHEMA;
        }
      }

      let res: Response;
      try {
        res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts }],
            generationConfig: genCfg
          }),
          signal: AbortSignal.timeout(perModelTimeoutMs)
        });

        // Nếu model từ chối responseSchema hoặc thinkingConfig (HTTP 400), tự động gọi lại với config cơ bản
        if (
          !res.ok &&
          res.status === 400 &&
          (useSchema || typeof thinkingBudget === "number") &&
          (!params.deadlineMs || params.deadlineMs - Date.now() >= 8000)
        ) {
          const retryTimeoutMs = params.deadlineMs
            ? Math.min(24000, Math.max(8000, params.deadlineMs - Date.now()))
            : 24000;
          const retryCfg: Record<string, unknown> = { temperature, maxOutputTokens: 8192 };
          if (expectJson) retryCfg.responseMimeType = "application/json";
          res = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ role: "user", parts }],
              generationConfig: retryCfg
            }),
            signal: AbortSignal.timeout(retryTimeoutMs)
          });
        }
      } catch (fetchErr) {
        const msg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
        errors.push({ model: modelName, status: 504, detail: `Timeout/network: ${msg.slice(0, 120)}` });
        continue;
      }

      if (res.ok) {
        const geminiJson = await res.json();
        const partsArr = Array.isArray(geminiJson?.candidates?.[0]?.content?.parts)
          ? geminiJson.candidates[0].content.parts
          : [];
        const rawCandidate = partsArr
          .filter((p: Record<string, unknown>) => !p?.thought && typeof p?.text === "string")
          .map((p: Record<string, unknown>) => String(p.text))
          .join("")
          .trim();
        return { ok: true as const, rawText: rawCandidate, modelUsed: modelName };
      }

      const modelStatus = res.status;
      const modelErrText = await res.text().catch(() => "");
      errors.push({ model: modelName, status: modelStatus, detail: modelErrText.slice(0, 140) });
      if (modelStatus === 401 || modelStatus === 403) break;
      if (modelStatus === 400 && !modelName.includes("preview")) break;
    }

    const primary = errors.find(e => e.status !== 404) || errors[0] || { model: params.geminiModel, status: 500, detail: "" };
    const summary = errors.map(e => `${e.model}:${e.status}`).join(", ");
    const errMsg = `Gemini API lỗi (${primary.status}): ${primary.detail || summary}`;
    if (primary.status === 429) {
      keyQuotaDead = true;
      lastQuotaError = errMsg;
    }
    return {
      ok: false as const,
      status: primary.status,
      error: errMsg
    };
  };

  try {
    const checkTranscriptMeaningful = (raw: string) => {
      const cleaned = raw
        .replace(/<[^>]+>/g, " ")
        .replace(/^["'“]+|["'”]+$/g, "")
        .replace(/\s{2,}/g, " ")
        .trim();
      const wordCount = countRealWords(cleaned);
      const unintelligible =
        !cleaned ||
        /^\[?(?:SILENT|TOO_QUIET|UNINTELLIGIBLE|NO_SPEECH|NO_AUDIBLE_SPEECH)\]?$/i.test(cleaned) ||
        wordCount < 2;
      return { cleaned, unintelligible, wordCount };
    };

    const estDurationSec = Math.max(
      Number(params.durationSec || 0),
      uploaded && uploaded.mimeType.includes("wav")
        ? Math.round(uploaded.sizeBytes / 32000)
        : uploaded && (uploaded.mimeType.includes("mp3") || uploaded.mimeType.includes("mpeg"))
          ? Math.round(uploaded.sizeBytes / 4000)
          : 0
    );
    const isSuspiciouslySparse = (wc: number) => {
      if (estDurationSec >= 45 && wc < 28) return true;
      if (uploaded && uploaded.sizeBytes > 250000 && wc < 22) return true;
      return false;
    };

    const topicHintEn = extractEnglishPromptHints(params.promptText);
    const contextSection = topicHintEn
      ? `EXAM QUESTIONS / TOPIC CONTEXT (use ONLY to disambiguate Vietnamese-accented pronunciation of topic words — NEVER invent answers the student did not say):\n"""\n${topicHintEn}\n"""\n\n`
      : "";

    let step1Model = "";
    let transcriptCheck = { cleaned: "", unintelligible: true, wordCount: 0 };
    let isTranscriptLocked = false;
    let lastStep1Err: { ok: false; status: number; error: string } | null = null;
    let dgDiagErr = "";

    // ƯU TIÊN 1: BẢN CHÉP DO GIÁO VIÊN TRỰC TIẾP CHỈNH SỬA (teacher:override)
    const startedAt = Date.now();
  // Khóa trần tổng 115 giây (thấp hơn hẳn mức 150s Wall-Clock của Supabase Free để TUYỆT ĐỐI không bị ngắt 546):
  // - Dành tối đa 82s đầu cho Whisper + xoay vòng Gemini chính chủ
  // - Luôn giữ lại tối thiểu ~33s cuối cho dự phòng Groq (chạy 3-8s là xong!)
  const totalDeadlineMs = startedAt + 115000;
  const geminiDeadlineMs = startedAt + 82000;

  const cleanOverride = String(params.overrideTranscript || "").replace(/\s{2,}/g, " ").trim();
    if (cleanOverride) {
      const ovCheck = checkTranscriptMeaningful(cleanOverride);
      if (!ovCheck.unintelligible) {
        step1Model = "teacher:override";
        transcriptCheck = ovCheck;
        isTranscriptLocked = true;
      }
    }

    // ƯU TIÊN 2: GROQ WHISPER LARGE V3 (CHẠY TRƯỚC ĐỂ TIẾT KIỆM 67% QUOTA GEMINI + NGHE RẤT TỐT FILE DÀI PHÒNG ỒN)
    // Khi Groq Whisper đã nghe đủ ý -> đưa thẳng sang Bước 2 (Gemini nghe Audio + đối chiếu bản chép để chấm & rà lại 1 lượt duy nhất!)
    let whisperTimedDraft = "";
    if (!isTranscriptLocked && params.groqApiKeys && params.groqApiKeys.length > 0 && params.signedAudioUrl) {
      const groqRes =
        params.precomputedWhisper !== undefined && params.precomputedWhisper !== null
          ? params.precomputedWhisper
          : await transcribeWithGroqWhisper({
              groqApiKeys: params.groqApiKeys,
              signedAudioUrl: params.signedAudioUrl,
              promptText: params.promptText
            });
      if (groqRes.ok && !groqRes.isSilent && countRealWords(groqRes.transcript) >= 2) {
        const gCheck = checkTranscriptMeaningful(groqRes.transcript);
        if (!gCheck.unintelligible && !isRepetitionLoopHallucination(gCheck.cleaned)) {
          step1Model = groqRes.modelUsed || "groq:whisper-large-v3";
          transcriptCheck = gCheck;
          whisperTimedDraft = (groqRes.timestampedDraft || groqRes.transcript).trim();
        }
      }
    }

    // ƯU TIÊN 3: DEEPGRAM NOVA-3 (CHỈ CHẠY KHI CHƯA CÓ WHISPER HOẶC WHISPER QUÁ THƯA CHỮ)
    if (
      !isTranscriptLocked &&
      (transcriptCheck.unintelligible || isSuspiciouslySparse(transcriptCheck.wordCount)) &&
      params.deepgramApiKeys &&
      params.deepgramApiKeys.length > 0 &&
      params.signedAudioUrl
    ) {
      const dgRes = await transcribeWithDeepgramNova3({
        deepgramApiKeys: params.deepgramApiKeys,
        signedAudioUrl: params.signedAudioUrl,
        promptText: params.promptText
      });
      if (dgRes.ok && !dgRes.isSilent && countRealWords(dgRes.transcript) >= 2) {
        const dgCheck = checkTranscriptMeaningful(dgRes.transcript);
        if (!dgCheck.unintelligible) {
          if (dgCheck.wordCount > transcriptCheck.wordCount) {
            step1Model = dgRes.modelUsed;
            transcriptCheck = dgCheck;
          }
          if (!isSuspiciouslySparse(dgCheck.wordCount)) {
            isTranscriptLocked = true;
          } else {
            dgDiagErr = `DG chỉ nghe được ${dgCheck.wordCount} từ/${estDurationSec}s (giọng nhỏ/vang phòng)`;
          }
        }
      } else if (!dgRes.ok) {
        dgDiagErr = dgRes.error;
      } else {
        dgDiagErr = "DG trả về im lặng/ít chữ";
      }
    }

    // ƯU TIÊN 4: CHỈ GỌI BƯỚC 1 GEMINI AUDIO TRANSCRIBE KHI WHISPER & DEEPGRAM KHÔNG NGHE ĐƯỢC HOẶC QUÁ THƯA CHỮ
    // Khi Whisper đã nghe đủ lời -> chuyển thẳng sang Bước 2 (Gemini vừa nghe audio đính kèm vừa rà lại bản chép & chấm trong 1 lượt duy nhất, tiết kiệm 50% quota + 50% CPU Supabase!)
    if (
      !isTranscriptLocked &&
      (transcriptCheck.unintelligible || isSuspiciouslySparse(transcriptCheck.wordCount)) &&
      uploaded &&
      !keyQuotaDead
    ) {
      const draftToVerify = whisperTimedDraft || (!transcriptCheck.unintelligible ? transcriptCheck.cleaned : "");
      const anchorSection = draftToVerify
        ? `ROUGH ACOUSTIC ASR DRAFT (Whisper has good coverage, BUT often mishears Vietnamese-accented words phonetically — e.g. hearing 'crowded place' as 'how to play', 'same hobby' as 'same upgrade', 'relax' as 'read the class', 'clear my mind' as 'click my mind' — and may hallucinate phrases during classroom silence):\n"""\n${draftToVerify.slice(0, 2600)}\n"""\n\n`
        : "";
      const fallbackPrompt =
        "You are a world-class verbatim English speech-to-text verifier specialized in Vietnamese students taking VSTEP Speaking exams in noisy classrooms.\n\n" +
        contextSection +
        anchorSection +
        "STRICT VERIFICATION RULES:\n" +
        "1. Listen carefully to the ENTIRE attached audio from 0:00 (including any quiet opening in 0:00-0:15) to the VERY LAST SECOND.\n" +
        "2. Transcribe ONLY the main student's ACTUAL SPOKEN WORDS in chronological order. DELETE any Whisper silence hallucinations or background chatter not spoken by the student (such as 'I'm going to go ahead and start the recording', 'I'm just going to go to the next one', 'Thank you for watching').\n" +
        "3. Fix nonsensical phonetic ASR mistakes by listening closely to the audio acoustics together with the VSTEP topic context AND neighboring sentences (for example, 'how to play' -> 'crowded place', 'same upgrade' -> 'same hobby', 'read the class' -> 'relax', 'click my mind' -> 'clear my mind'; if the next sentence says 'walking on the beach', decode 'a big vacation' accurately as 'a beach vacation'; never paraphrase 'Let's talk about traveling' into 'Please talk about your journey').\n" +
        "4. VIETNAMESE FOOD & PLACE PROPER NOUNS: When a student names a Vietnamese dish or place as an example (e.g. 'hu tieu muc', 'banh canh', 'pho', 'bun bo', 'banh mi', 'Da Lat', 'Vung Tau', 'Phu Quoc', 'Nha Trang'), transcribe the real Vietnamese proper noun clearly in Latin spelling — NEVER let English-only ASR twist a Vietnamese dish name into English nonsense like 'how to make'.\n" +
        "5. CRITICAL ANTI-REWRITE RULE: NEVER replace a clearly spoken off-topic English word just to force it onto the exam topic (if you genuinely hear 'I drink coffee and tea', KEEP 'coffee and tea' verbatim so Step 2 can flag it as off-topic). Also preserve exact spoken singular/plural forms, self-corrections, and the true final word before cutoff (e.g. keep 'carton box' verbatim without adding '-es', and hear the exact ending word like 'glass' rather than guessing 'plastic').\n" +
        "6. Preserve all real grammar mistakes, missing articles/prepositions, and hesitations verbatim.\n" +
        "7. Output ONLY clean plain transcript text (no timestamps, no commentary) or NO_AUDIBLE_SPEECH.";

      const fbRes = await callModel(
        [
          { fileData: { mimeType: uploaded.mimeType, fileUri: uploaded.fileUri } },
          { text: fallbackPrompt }
        ],
        0.0,
        false,
        false,
        256,
        proAudioModels
      );
      if (fbRes.ok) {
        const fbCheck = checkTranscriptMeaningful(fbRes.rawText);
        // Cho phép rút gọn xuống tới 45% số từ của Whisper nếu Whisper bịa dài dòng trong khoảng im lặng
        const minAcceptableWords = whisperTimedDraft
          ? Math.max(4, Math.floor(transcriptCheck.wordCount * 0.45))
          : Math.max(2, transcriptCheck.wordCount + 1);
        if (
          !fbCheck.unintelligible &&
          !isRepetitionLoopHallucination(fbCheck.cleaned) &&
          !WHISPER_SILENCE_HALLUCINATIONS.some(rx => rx.test(fbCheck.cleaned)) &&
          fbCheck.wordCount >= minAcceptableWords
        ) {
          step1Model = step1Model ? `${step1Model}+${fbRes.modelUsed}` : fbRes.modelUsed;
          transcriptCheck = fbCheck;
          isTranscriptLocked = true;
        }
      } else {
        lastStep1Err = fbRes;
      }

      if (lastStep1Err && transcriptCheck.unintelligible) return lastStep1Err;
    }

    // Chỉ báo "quá nhỏ / không nhận diện được" khi gần như không nghe được bất kỳ lời nói nào trong cả file
    if (transcriptCheck.unintelligible) {
      return {
        ok: true as const,
        parsed: {
          recognized_transcript: "",
          internal_score: 0,
          level_assessment: "Bài nói quá nhỏ và hệ thống không nhận diện được",
          estimated_band: "Chưa đạt B1",
          overall_comment:
            "Bài nói quá nhỏ hoặc hầu như không có tiếng nói nên hệ thống không nhận diện được nội dung trong phần này. Bạn hãy kiểm tra lại micro, đặt micro gần miệng hơn, nói to và rõ hơn rồi ghi âm nộp lại nhé!",
          criteria: {
            pronunciation_intonation:
              "Bài nói quá nhỏ và hệ thống không nhận diện được giọng nói để đánh giá phát âm và ngữ điệu.",
            grammar: "Hệ thống không nhận diện được lời nói nên chưa thể đánh giá ngữ pháp.",
            vocabulary_vietlish: "Hệ thống không nhận diện được lời nói nên chưa thể đánh giá từ vựng.",
            coherence_logic: "Cần thu lại phần này rõ tiếng hơn để Trợ lý Miss Nguyệt có thể chấm đầy đủ."
          },
          pronunciation_fixes: [],
          language_corrections: [],
          idea_expansions: [],
          natural_spoken_version: "",
          _meta: {
            mime_type: uploaded?.mimeType || "text/plain",
            file_bytes: uploaded?.sizeBytes || 0,
            model_step1: step1Model
          }
        }
      };
    }

    const verifiedTranscript = transcriptCheck.cleaned;
    const step1WordCount = transcriptCheck.wordCount;

    // BƯỚC 2: CHẤM BÀI (GỬI AUDIO + BẢN CHÉP, HOẶC TEXT-ONLY SIÊU NHANH KHI GV XÁC THỰC TRANSCRIPT)
    // Có tự động thử lại 1 lần ở temperature=0 nếu JSON trả về bị lỗi cú pháp/cắt ngang
    const gradingPrompt = params.buildGradingPrompt(verifiedTranscript, isTranscriptLocked, isTextOnlyOverride);
    let parsed: Record<string, unknown> | null = null;
    let step2Model = "";
    let lastParseErr = "";

    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0 && params.deadlineMs && params.deadlineMs - Date.now() < 12000) break;
      const promptForAttempt =
        attempt === 0
          ? gradingPrompt
          : `${gradingPrompt}\n\nLƯU Ý BẮT BUỘC: Trả về ĐÚNG 1 đối tượng JSON chuẩn RFC 8259, không có dấu phẩy thừa trước } hoặc ], mọi chuỗi phải escape dấu ngoặc kép đúng chuẩn.`;
      // Tối ưu thinkingBudget=128: vừa đủ suy luận sâu giữ chuẩn band VSTEP, vừa tiết kiệm ~25% chi phí output & phản hồi nhanh hơn
      const step2ThinkingBudget = attempt === 0 ? 128 : 0;
      const step2Parts: Array<Record<string, unknown>> = uploaded
        ? [
            { fileData: { mimeType: uploaded.mimeType, fileUri: uploaded.fileUri } },
            { text: promptForAttempt }
          ]
        : [{ text: promptForAttempt }];
      const step2 = await callModel(
        step2Parts,
        attempt === 0 ? 0.2 : 0.0,
        true,
        true,
        step2ThinkingBudget
      );

      if (!step2.ok) {
        return {
          ...step2,
          partialTranscript: verifiedTranscript,
          partialStep1Model: step1Model,
          dgDiagErr
        };
      }

      try {
        const candidate = parseModelJson(step2.rawText);
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
          parsed = candidate as Record<string, unknown>;
          step2Model = step2.modelUsed;
          break;
        }
        lastParseErr = "AI trả về dữ liệu JSON không đúng định dạng đối tượng.";
      } catch (parseErr) {
        lastParseErr = parseErr instanceof Error ? parseErr.message : String(parseErr);
      }
    }

    if (!parsed) {
      return {
        ok: false as const,
        status: 502,
        error: `AI trả về JSON chưa hợp lệ (${lastParseErr}). Vui lòng bấm chấm lại.`,
        partialTranscript: verifiedTranscript,
        partialStep1Model: step1Model,
        dgDiagErr
      };
    }

    // Nếu bản chép đến từ Giáo viên (teacher:override) hoặc Deepgram chuẩn -> giữ nguyên; ngược lại giữ bản đã rà khớp âm thanh
    const step2Transcript = String(parsed.recognized_transcript || "").trim();
    const step2WordCount = countRealWords(step2Transcript);
    const step1Gaps = (verifiedTranscript.match(/\[\.\.\.\]/g) || []).length;
    const step2Gaps = (step2Transcript.match(/\[\.\.\.\]/g) || []).length;
    const step2LooksValid =
      !isTranscriptLocked &&
      step2WordCount >= Math.max(2, Math.floor(step1WordCount * 0.9)) &&
      step2WordCount <= Math.max(step1WordCount * 2.5, step1WordCount + 120) &&
      !isRepetitionLoopHallucination(step2Transcript);

    const finalTranscript = isTranscriptLocked
      ? verifiedTranscript
      : step2LooksValid && (step2WordCount >= Math.floor(step1WordCount * 0.92) || step2Gaps < step1Gaps)
        ? step2Transcript
        : verifiedTranscript;

    parsed.recognized_transcript = finalTranscript || "";
    parsed._meta = {
      mime_type: uploaded?.mimeType || "text/plain",
      file_bytes: uploaded?.sizeBytes || 0,
      model_step1: step1Model,
      model_step2: step2Model,
      words_step1: step1WordCount,
      words_step2: step2WordCount,
      words_final: countRealWords(finalTranscript),
      ...(dgDiagErr ? { dg_err: dgDiagErr } : {}),
      dg_keys: params.deepgramApiKeys ? params.deepgramApiKeys.length : 0
    };
    return { ok: true as const, parsed };
  } finally {
    if (uploaded?.fileName) {
      await deleteGeminiFileBestEffort(params.geminiApiKey, uploaded.fileName);
    }
  }
}

async function callGeminiAudioGradeStreaming(params: {
  geminiApiKeys: string[];
  openRouterApiKeys: string[];
  deepgramApiKeys: string[];
  groqApiKeys: string[];
  geminiModel: string;
  signedAudioUrl: string;
  audioPath: string;
  promptText: string;
  durationSec?: number;
  overrideTranscript?: string;
  buildGradingPrompt: (verifiedTranscript: string, transcriptLocked: boolean, textOnlyOverride: boolean) => string;
}) {
  const startedAt = Date.now();
  // Khóa trần tổng 115 giây (thấp hơn hẳn mức 150s Wall-Clock của Supabase Free để TUYỆT ĐỐI không bị ngắt 546):
  // - Dành tối đa 82s đầu cho Whisper + xoay vòng Gemini chính chủ
  // - Luôn giữ lại tối thiểu ~33s cuối cho dự phòng Groq (chạy 3-8s là xong!)
  const totalDeadlineMs = startedAt + 115000;
  const geminiDeadlineMs = startedAt + 82000;

  const cleanOverride = String(params.overrideTranscript || "").replace(/\s{2,}/g, " ").trim();
  const hasOverride = Boolean(cleanOverride && countRealWords(cleanOverride) >= 2);

  // Chạy Groq Whisper 1 lần dùng chung trước khi gọi Gemini để tránh chép lời lặp lại và sẵn sàng dự phòng khi Gemini 429
  let precomputedWhisper:
    | { ok: true; transcript: string; timestampedDraft: string; isSilent: boolean; modelUsed: string }
    | { ok: false; error: string }
    | null = null;
  if (!hasOverride && params.groqApiKeys && params.groqApiKeys.length > 0 && params.signedAudioUrl) {
    precomputedWhisper = await transcribeWithGroqWhisper({
      groqApiKeys: params.groqApiKeys,
      signedAudioUrl: params.signedAudioUrl,
      promptText: params.promptText
    });
  }

  let savedTranscript =
    hasOverride
      ? cleanOverride
      : precomputedWhisper && precomputedWhisper.ok && !precomputedWhisper.isSilent
        ? precomputedWhisper.transcript
        : "";
  let savedStep1Model =
    hasOverride
      ? "teacher:override"
      : precomputedWhisper && precomputedWhisper.ok && !precomputedWhisper.isSilent
        ? precomputedWhisper.modelUsed
        : "";
  let savedDgErr = "";

  let lastErr: { ok: false; status: number; error: string } = {
    ok: false,
    status: 500,
    error: "Chưa cấu hình GEMINI_API_KEY."
  };

  // Nếu giáo viên bật OPENROUTER_PRIORITY=true hoặc không gắn GEMINI_API_KEY -> gọi thẳng OpenRouter (Gemini 2.5 Flash trả phí)
  const preferOpenRouter =
    params.openRouterApiKeys.length > 0 &&
    (params.geminiApiKeys.length === 0 ||
      String(Deno.env.get("OPENROUTER_PRIORITY") || "").toLowerCase() === "true");

  if (preferOpenRouter) {
    const orFirst = await callOpenRouterAudioGrade({
      openRouterApiKeys: params.openRouterApiKeys,
      signedAudioUrl: params.signedAudioUrl,
      audioPath: params.audioPath,
      promptText: params.promptText,
      savedTranscript,
      savedStep1Model,
      overrideTranscript: params.overrideTranscript,
      buildGradingPrompt: params.buildGradingPrompt
    });
    if (orFirst.ok) return orFirst;
    lastErr = { ok: false, status: orFirst.status, error: orFirst.error };
  }

  // Xoay vòng tối đa 3 Gemini API key (đã đảo thứ tự ngẫu nhiên mỗi lượt ở parseGeminiApiKeys).
  // Giới hạn tối đa 2 lần stream upload file ghi âm qua TLS + khóa chặt hạn mức 82s để luôn dư thời gian cho Groq và không bao giờ dính lỗi 546 (150s)!
  const keysToTry = params.geminiApiKeys.slice(0, 3);
  for (let idx = 0; idx < keysToTry.length; idx++) {
    if (idx > 0 && geminiDeadlineMs - Date.now() < 12000) break;
    const useLightTextOnlyOnThirdKey = idx >= 2 && !hasOverride && countRealWords(savedTranscript) >= 2;
    if (idx >= 2 && !hasOverride && !useLightTextOnlyOnThirdKey) break;

    const key = keysToTry[idx];
    const res = await callGeminiAudioGradeWithSingleKey({
      geminiApiKey: key,
      deepgramApiKeys: params.deepgramApiKeys,
      groqApiKeys: params.groqApiKeys,
      geminiModel: params.geminiModel,
      signedAudioUrl: params.signedAudioUrl,
      audioPath: params.audioPath,
      promptText: params.promptText,
      durationSec: params.durationSec,
      overrideTranscript: useLightTextOnlyOnThirdKey ? savedTranscript : params.overrideTranscript,
      deadlineMs: geminiDeadlineMs,
      precomputedWhisper,
      buildGradingPrompt: params.buildGradingPrompt
    });
    if (res.ok) return res;

    const partialT = String((res as Record<string, unknown>).partialTranscript || "").trim();
    if (countRealWords(partialT) > countRealWords(savedTranscript)) {
      savedTranscript = partialT;
      savedStep1Model = String((res as Record<string, unknown>).partialStep1Model || savedStep1Model || "").trim();
    }
    if ((res as Record<string, unknown>).dgDiagErr) {
      savedDgErr = String((res as Record<string, unknown>).dgDiagErr || "");
    }
    lastErr = { ok: false, status: res.status, error: res.error };
    if (res.status === 400) break;
  }

  // DỰ PHÒNG TỰ ĐỘNG QUA OPENROUTER (GOOGLE/GEMINI-2.5-FLASH TRẢ PHÍ — NGHE ĐỦ AUDIO GỐC) KHI GEMINI FREE BỊ 429
  if (!preferOpenRouter && params.openRouterApiKeys.length > 0 && lastErr.status !== 400) {
    const orRes = await callOpenRouterAudioGrade({
      openRouterApiKeys: params.openRouterApiKeys,
      signedAudioUrl: params.signedAudioUrl,
      audioPath: params.audioPath,
      promptText: params.promptText,
      savedTranscript,
      savedStep1Model,
      overrideTranscript: params.overrideTranscript,
      buildGradingPrompt: params.buildGradingPrompt
    });
    if (orRes.ok) return orRes;
    lastErr = {
      ok: false,
      status: orRes.status,
      error: `${lastErr.error} | OpenRouter: ${orRes.error.slice(0, 140)}`
    };
  }

  // CHẾ ĐỘ DỰ PHÒNG TỰ ĐỘNG QUA GROQ AI KHI GEMINI CHẠM HẠN MỨC (429) HOẶC LỖI TẠM THỜI
  if (params.groqApiKeys && params.groqApiKeys.length > 0 && lastErr.status !== 400) {
    if (countRealWords(savedTranscript) < 2 && params.deepgramApiKeys && params.deepgramApiKeys.length > 0 && params.signedAudioUrl) {
      const dgRes = await transcribeWithDeepgramNova3({
        deepgramApiKeys: params.deepgramApiKeys,
        signedAudioUrl: params.signedAudioUrl,
        promptText: params.promptText
      });
      if (dgRes.ok && !dgRes.isSilent && countRealWords(dgRes.transcript) >= 2) {
        savedTranscript = dgRes.transcript;
        savedStep1Model = dgRes.modelUsed;
      } else if (!dgRes.ok) {
        savedDgErr = dgRes.error;
      }
    }

    if (countRealWords(savedTranscript) < 2) {
      return {
        ok: true as const,
        parsed: {
          recognized_transcript: "",
          internal_score: 0,
          level_assessment: "Bài nói quá nhỏ và hệ thống không nhận diện được",
          estimated_band: "Chưa đạt B1",
          overall_comment:
            "Bài nói quá nhỏ hoặc hầu như không có tiếng nói nên hệ thống không nhận diện được nội dung trong phần này. Bạn hãy kiểm tra lại micro, đặt micro gần miệng hơn, nói to và rõ hơn rồi ghi âm nộp lại nhé!",
          criteria: {
            pronunciation_intonation:
              "Bài nói quá nhỏ và hệ thống không nhận diện được giọng nói để đánh giá phát âm và ngữ điệu.",
            grammar: "Hệ thống không nhận diện được lời nói nên chưa thể đánh giá ngữ pháp.",
            vocabulary_vietlish: "Hệ thống không nhận diện được lời nói nên chưa thể đánh giá từ vựng.",
            coherence_logic: "Cần thu lại phần này rõ tiếng hơn để Trợ lý Miss Nguyệt có thể chấm đầy đủ."
          },
          pronunciation_fixes: [],
          language_corrections: [],
          idea_expansions: [],
          natural_spoken_version: "",
          _meta: {
            mime_type: "audio/unknown",
            file_bytes: 0,
            model_step1: savedStep1Model,
            gemini_fallback: lastErr.error.slice(0, 120)
          }
        }
      };
    }

    const fallbackPrompt = params.buildGradingPrompt(savedTranscript, true, true);
    const groqGrade = await callGroqChatJsonGrade({
      groqApiKeys: params.groqApiKeys,
      promptText: fallbackPrompt,
      deadlineMs: totalDeadlineMs
    });

    if (groqGrade.ok) {
      const parsed = groqGrade.parsed;
      parsed.recognized_transcript = savedTranscript;
      const crit =
        parsed.criteria && typeof parsed.criteria === "object"
          ? (parsed.criteria as Record<string, unknown>)
          : {};
      const existingPronNote = String(crit.pronunciation_intonation || "").trim();
      const backupSuffix =
        " (Do Gemini tạm hết lượt chấm miễn phí trong ngày, bài được chấm dự phòng bằng Groq AI sát theo bản chép âm thanh.)";
      crit.pronunciation_intonation = existingPronNote
        ? `${existingPronNote}${backupSuffix}`
        : `Hệ thống chấm dự phòng bằng Groq AI sát theo bản chép âm thanh và gợi ý từ dễ sai IPA.`;
      parsed.criteria = crit;
      parsed._meta = {
        mime_type: "text/plain",
        file_bytes: 0,
        model_step1: savedStep1Model || "groq:whisper-large-v3",
        model_step2: `${groqGrade.modelUsed} (fallback)`,
        words_step1: countRealWords(savedTranscript),
        words_final: countRealWords(savedTranscript),
        ...(savedDgErr ? { dg_err: savedDgErr } : {}),
        gemini_fallback_status: lastErr.status
      };
      return { ok: true as const, parsed };
    } else if (groqGrade.error) {
      lastErr = {
        ok: false,
        status: lastErr.status,
        error: `${lastErr.error} | Dự phòng Groq: ${groqGrade.error.slice(0, 120)}`
      };
    }
  }

  return {
    ok: false as const,
    status: lastErr.status,
    error:
      keysToTry.length > 1
        ? `${lastErr.error} (đã thử xoay vòng ${keysToTry.length} API key)`
        : lastErr.error
  };
}

// ============================================================================
// CHẤM 1 PART CỤ THỂ VÀ LƯU DẦN (KHÔNG BAO GIỜ QUÁ TẢI RAM/CPU)
// ============================================================================
async function gradeOnePartOfSubmission(
  admin: SupabaseClient,
  geminiApiKeys: string[],
  geminiModel: string,
  sub: SubmissionRow,
  existingReview: ReviewRow | null,
  partNum: 1 | 2 | 3,
  options: { releaseNow?: boolean; resetExisting?: boolean; overrideTranscript?: string }
) {
  const nowIso = new Date().toISOString();
  const prevRetry = existingReview?.retry_count || 0;
  const targetLevel = String(sub.target_level || "B1").toUpperCase() === "B2" ? "B2" : "B1";
  const testTitle =
    sub.test_title ||
    (sub.test_id >= 101
      ? `Full Mock Test ${String(sub.test_id - 100).padStart(2, "0")} · Speaking`
      : `VSTEP Speaking Mock Test ${String(sub.test_id).padStart(2, "0")}`);

  const submittedMs = new Date(sub.submitted_at || sub.created_at || Date.now()).getTime();
  const baseMs = isNaN(submittedMs) ? Date.now() : submittedMs;
  let releaseAtIso = new Date(baseMs + RELEASE_DELAY_HOURS * 3600 * 1000).toISOString();
  if (options.releaseNow) {
    releaseAtIso = nowIso;
  } else if (existingReview?.release_at) {
    releaseAtIso = existingReview.release_at;
  } else if (sub.release_at) {
    releaseAtIso = sub.release_at;
  }

  const audioPaths: Record<1 | 2 | 3, string> = {
    1: String(sub.audio_path_p1 || "").trim(),
    2: String(sub.audio_path_p2 || "").trim(),
    3: String(sub.audio_path_p3 || "").trim()
  };

  if (!audioPaths[1] && !audioPaths[2] && !audioPaths[3]) {
    const noAudioMsg = "Bài nộp không có tệp ghi âm nào ở cả 3 Part.";
    await admin.from("mock_speaking_ai_reviews").upsert(
      {
        id: sub.id,
        submission_id: sub.id,
        student_key: sub.student_key,
        student_name: sub.student_name,
        class_code: sub.class_code || "",
        test_id: sub.test_id,
        target_level: targetLevel,
        status: "no_audio",
        release_at: releaseAtIso,
        error_message: noAudioMsg,
        retry_count: MAX_AUTO_RETRIES,
        updated_at: nowIso
      },
      { onConflict: "id" }
    );
    await admin.from("mock_speaking_submissions").update({ status: "no_audio", updated_at: nowIso }).eq("id", sub.id);
    return { ok: false, status: 400, error: noAudioMsg };
  }

  const promptsMap: Record<1 | 2 | 3, string> = {
    1: String(sub.prompt_part1 || "").trim(),
    2: String(sub.prompt_part2 || "").trim(),
    3: String(sub.prompt_part3 || "").trim()
  };
  const durationsMap: Record<1 | 2 | 3, number> = {
    1: Number(sub.duration_p1) || 0,
    2: Number(sub.duration_p2) || 0,
    3: Number(sub.duration_p3) || 0
  };

  const existingJson =
    !options.resetExisting && existingReview?.review_json && typeof existingReview.review_json === "object"
      ? JSON.parse(JSON.stringify(existingReview.review_json))
      : {};
  const partsObj: Record<string, ReturnType<typeof normalizePartReview>> =
    existingJson.parts && typeof existingJson.parts === "object" ? existingJson.parts : {};

  const targetAudioPath = audioPaths[partNum];
  const partKey = `part${partNum}`;

  if (!targetAudioPath) {
    partsObj[partKey] = buildSkippedPartReview(partNum);
  } else {
    const { data: signedData, error: signErr } = await admin.storage
      .from(AUDIO_BUCKET)
      .createSignedUrl(targetAudioPath, 180);

    if (signErr || !signedData?.signedUrl) {
      partsObj[partKey] = buildSkippedPartReview(partNum);
    } else {
      const deepgramApiKeys = parseDeepgramApiKeys();
      const groqApiKeys = parseGroqApiKeys();
      const openRouterApiKeys = parseOpenRouterApiKeys();
      const gemRes = await callGeminiAudioGradeStreaming({
        geminiApiKeys,
        openRouterApiKeys,
        deepgramApiKeys,
        groqApiKeys,
        geminiModel,
        signedAudioUrl: signedData.signedUrl,
        audioPath: targetAudioPath,
        promptText: promptsMap[partNum],
        durationSec: durationsMap[partNum],
        overrideTranscript: options.overrideTranscript,
        buildGradingPrompt: (verifiedTranscript: string, transcriptLocked: boolean, textOnlyOverride: boolean) =>
          buildPartGradingPrompt({
            partNum,
            testTitle,
            promptText: promptsMap[partNum],
            verifiedTranscript,
            transcriptLocked,
            textOnlyOverride,
            durationSec: durationsMap[partNum],
            targetLevel
          })
      });

      if (!gemRes.ok) {
        const nextRetry = prevRetry + 1;
        await admin.from("mock_speaking_ai_reviews").upsert(
          {
            id: sub.id,
            submission_id: sub.id,
            student_key: sub.student_key,
            student_name: sub.student_name,
            class_code: sub.class_code || "",
            test_id: sub.test_id,
            target_level: targetLevel,
            status: "error",
            release_at: releaseAtIso,
            review_json: Object.keys(partsObj).length > 0 ? { ...existingJson, parts: partsObj } : existingReview?.review_json || null,
            error_message: `[Part ${partNum}] ${gemRes.error.slice(0, 220)}`,
            retry_count: nextRetry,
            updated_at: new Date().toISOString()
          },
          { onConflict: "id" }
        );
        await admin
          .from("mock_speaking_submissions")
          .update({ status: "pending_retry", release_at: releaseAtIso, updated_at: new Date().toISOString() })
          .eq("id", sub.id);

        return {
          ok: false,
          status: 502,
          error: `[Part ${partNum}] ${gemRes.error}`
        };
      }

      partsObj[partKey] = normalizePartReview(gemRes.parsed || {}, partNum);
    }
  }

  // Đánh dấu tự động các Part không có file audio là skipped để không phải chờ thêm
  for (const n of [1, 2, 3] as Array<1 | 2 | 3>) {
    if (!audioPaths[n] && !partsObj[`part${n}`]) {
      partsObj[`part${n}`] = buildSkippedPartReview(n);
    }
  }

  const allThreeDone = Boolean(partsObj.part1 && partsObj.part2 && partsObj.part3);
  const doneIso = new Date().toISOString();

  if (!allThreeDone) {
    // Lưu tạm kết quả từng Part đã xong
    await admin.from("mock_speaking_ai_reviews").upsert(
      {
        id: sub.id,
        submission_id: sub.id,
        student_key: sub.student_key,
        student_name: sub.student_name,
        class_code: sub.class_code || "",
        test_id: sub.test_id,
        target_level: targetLevel,
        status: "grading",
        release_at: releaseAtIso,
        review_json: {
          target_level: targetLevel,
          parts: partsObj
        },
        error_message: "",
        retry_count: 0,
        updated_at: doneIso
      },
      { onConflict: "id" }
    );
    await admin
      .from("mock_speaking_submissions")
      .update({ status: "grading", release_at: releaseAtIso, updated_at: doneIso })
      .eq("id", sub.id);

    return {
      ok: true,
      status: 200,
      part_done: partNum,
      all_done: false,
      ai_status: "grading",
      release_at: releaseAtIso
    };
  }

  // Đủ cả 3 Part -> tổng hợp điểm tổng VSTEP Speaking (P1: 25%, P2: 35%, P3: 40%)
  const p1 = partsObj.part1;
  const p2 = partsObj.part2;
  const p3 = partsObj.part3;
  const gradedAudioCount = [p1, p2, p3].filter(p => !p.skipped).length;
  const rawWeighted = p1.internal_score * 0.25 + p2.internal_score * 0.35 + p3.internal_score * 0.4;
  const overallScore = roundQuarterStep(rawWeighted);
  const overallBand = scoreToBandLabel(overallScore);

  const completedPartsText = [1, 2, 3]
    .filter(n => !partsObj[`part${n}`].skipped)
    .map(n => `Part ${n} (${partsObj[`part${n}`].estimated_band})`)
    .join(", ");
  const skippedParts = [1, 2, 3].filter(n => partsObj[`part${n}`].skipped);

  const overallComment = [
    `Tổng thể bài thi thử đạt mức ${overallBand} theo mục tiêu Level ${targetLevel}. Kết quả chi tiết từng phần: ${completedPartsText}.`,
    skippedParts.length > 0
      ? `Lưu ý: bạn còn thiếu bản ghi âm ở Part ${skippedParts.join(", ")} nên điểm tổng bị ảnh hưởng.`
      : `Bạn đã hoàn thành đủ cả 3 phần thi; hãy xem kỹ từng tab Part 1, Part 2, Part 3 bên dưới để luyện sửa phát âm, chữa cụm Vietlish và nâng cấp ý tưởng.`
  ].join(" ");

  const fullReviewJson = {
    overall_score: overallScore,
    estimated_band: overallBand,
    target_level: targetLevel,
    overall_comment: stripNumericScores(overallComment),
    completed_parts_count: gradedAudioCount,
    parts: {
      part1: p1,
      part2: p2,
      part3: p3
    }
  };

  const isAlreadyReleased = new Date(releaseAtIso).getTime() <= Date.now();

  const { error: revErr } = await admin.from("mock_speaking_ai_reviews").upsert(
    {
      id: sub.id,
      submission_id: sub.id,
      student_key: sub.student_key,
      student_name: sub.student_name,
      class_code: sub.class_code || "",
      test_id: sub.test_id,
      target_level: targetLevel,
      status: "ready",
      release_at: releaseAtIso,
      review_json: fullReviewJson,
      error_message: "",
      retry_count: 0,
      student_seen_at: null,
      updated_at: doneIso
    },
    { onConflict: "id" }
  );

  if (revErr) {
    return { ok: false, status: 500, error: `Lỗi lưu bài sửa: ${revErr.message}` };
  }

  await admin
    .from("mock_speaking_submissions")
    .update({
      status: isAlreadyReleased ? "ready" : "scheduled",
      release_at: releaseAtIso,
      updated_at: doneIso
    })
    .eq("id", sub.id);

  return {
    ok: true,
    status: 200,
    part_done: partNum,
    all_done: true,
    ai_status: isAlreadyReleased ? "ready" : "scheduled",
    release_at: releaseAtIso,
    review_json: fullReviewJson
  };
}

function findNextPendingPart(sub: SubmissionRow, rev: ReviewRow | null): (1 | 2 | 3) | null {
  const rj = rev?.review_json && typeof rev.review_json === "object" ? (rev.review_json as Record<string, unknown>) : null;
  const parts = rj?.parts && typeof rj.parts === "object" ? (rj.parts as Record<string, unknown>) : {};
  const paths: Record<1 | 2 | 3, string> = {
    1: String(sub.audio_path_p1 || "").trim(),
    2: String(sub.audio_path_p2 || "").trim(),
    3: String(sub.audio_path_p3 || "").trim()
  };
  for (const n of [1, 2, 3] as Array<1 | 2 | 3>) {
    if (!parts[`part${n}`] && paths[n]) return n;
  }
  for (const n of [1, 2, 3] as Array<1 | 2 | 3>) {
    if (!parts[`part${n}`]) return n;
  }
  return null;
}

function sanitizeReviewForStudent(reviewJson: Record<string, unknown> | null) {
  if (!reviewJson || typeof reviewJson !== "object") return null;
  const clone = JSON.parse(JSON.stringify(reviewJson));
  delete clone.overall_score;
  delete clone.internal_score;

  const tOv = clone.teacher_override && typeof clone.teacher_override === "object" ? clone.teacher_override : null;
  if (tOv) {
    delete tOv.overall_score;
    delete tOv.reviewed_by;
    if (tOv.parts && typeof tOv.parts === "object") {
      ["part1", "part2", "part3"].forEach(k => {
        if (tOv.parts[k] && typeof tOv.parts[k] === "object") {
          delete tOv.parts[k].score;
        }
      });
    }
    // Nếu GV chọn ẩn bài chấm AI (do không đồng ý hoặc tự chấm hoàn toàn) -> gỡ sạch dữ liệu AI ở server
    if (tOv.hide_ai_review) {
      delete clone.parts;
      clone.ai_hidden_by_teacher = true;
      clone.estimated_band = String(tOv.overall_band || "").trim();
      clone.overall_comment = String(tOv.overall_comment || "").trim();
      return clone;
    }
  }

  if (clone.parts && typeof clone.parts === "object") {
    ["part1", "part2", "part3"].forEach(k => {
      if (clone.parts[k] && typeof clone.parts[k] === "object") {
        delete clone.parts[k].internal_score;
        delete clone.parts[k]._meta;
      }
    });
  }
  return clone;
}

async function verifyTeacherFromRequest(admin: SupabaseClient, req: Request): Promise<{ isTeacher: boolean; email: string }> {
  const authHeader = req.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) return { isTeacher: false, email: "" };
  const jwt = authHeader.replace(/^Bearer\s+/i, "").trim();
  const { data: authData, error: authErr } = await admin.auth.getUser(jwt);
  if (authErr || !authData?.user) return { isTeacher: false, email: "" };
  const email = String(authData.user.email || "").trim().toLowerCase();
  const { data: teacherRow } = await admin.from("teachers").select("email").ilike("email", email).maybeSingle();
  return { isTeacher: Boolean(teacherRow), email };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return jsonResponse({ ok: false, error: "Method not allowed" }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
    const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    const geminiApiKeys = parseGeminiApiKeys();
    const openRouterApiKeys = parseOpenRouterApiKeys();
    const groqApiKeys = parseGroqApiKeys();
    const geminiModel = Deno.env.get("GEMINI_MODEL") || "gemini-flash-latest";
    const cronSecretEnv = Deno.env.get("CRON_SECRET") || "";

    if (!supabaseUrl || !supabaseServiceRoleKey) {
      return jsonResponse({ ok: false, error: "Thiếu cấu hình Supabase trên Edge Function." }, 500);
    }

    const admin = createClient(supabaseUrl, supabaseServiceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false }
    });

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || body?.mode || "").trim();

    const incomingCronSecret = req.headers.get("x-cron-secret") || "";
    const isCronCall = Boolean(cronSecretEnv && incomingCronSecret && incomingCronSecret === cronSecretEnv);

    // ========================================================================
    // ACTION 1: TẠO SIGNED UPLOAD URL CHO 3 FILE AUDIO (HỌC VIÊN)
    // ========================================================================
    if (action === "create_upload_urls") {
      const studentName = String(body?.student_name || "").trim();
      const classCode = String(body?.class_code || "").trim().toUpperCase();
      const testId = parseInt(String(body?.test_id || "0"), 10);
      const targetLevel = String(body?.target_level || "B1").toUpperCase() === "B2" ? "B2" : "B1";
      const partsMeta = body?.parts && typeof body.parts === "object" ? body.parts : {};

      if (!studentName || studentName.length < 2) {
        return jsonResponse({ ok: false, error: "Thiếu họ tên học viên." }, 400);
      }
      if (!Number.isFinite(testId) || testId < 1 || testId > 999) {
        return jsonResponse({ ok: false, error: "Mã đề thi (test_id) không hợp lệ." }, 400);
      }

      const studentKey = normalizeStudentKey(studentName, classCode);
      const sinceIso = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
      const { count: recentCount } = await admin
        .from("mock_speaking_submissions")
        .select("id", { count: "exact", head: true })
        .eq("student_key", studentKey)
        .eq("test_id", testId)
        .neq("status", "uploading")
        .gte("created_at", sinceIso);

      if ((recentCount || 0) >= MAX_SUBMISSIONS_PER_TEST_24H) {
        return jsonResponse(
          { ok: false, error: `Bạn đã nộp tối đa ${MAX_SUBMISSIONS_PER_TEST_24H} lần cho Đề ${testId} trong 24 giờ qua.` },
          429
        );
      }

      const submissionId = `mock_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
      const folderSlug = `${toAsciiSlug(classCode || "lop", "lop")}_${toAsciiSlug(studentName, "hv")}`;
      const uploads: Record<string, { path: string; token: string; signedUrl: string }> = {};

      for (const pNum of [1, 2, 3]) {
        const meta = partsMeta[String(pNum)] || partsMeta[pNum];
        if (!meta || !meta.present) continue;
        const ext = pickAudioExtension(String(meta.mimeType || "audio/webm"));
        const objectPath = `${folderSlug}/test_${String(testId).padStart(2, "0")}/${submissionId}/part${pNum}.${ext}`;
        const { data: signedData, error: signErr } = await admin.storage
          .from(AUDIO_BUCKET)
          .createSignedUploadUrl(objectPath);

        if (signErr || !signedData) {
          return jsonResponse(
            { ok: false, error: `Không tạo được link upload Part ${pNum}: ${signErr?.message || "Storage error"}` },
            500
          );
        }
        uploads[String(pNum)] = {
          path: objectPath,
          token: signedData.token,
          signedUrl: signedData.signedUrl
        };
      }

      if (Object.keys(uploads).length === 0) {
        return jsonResponse({ ok: false, error: "Chưa có bản ghi âm nào ở Part 1, Part 2 hoặc Part 3 để nộp." }, 400);
      }

      const nowIso = new Date().toISOString();
      const { error: insErr } = await admin.from("mock_speaking_submissions").insert({
        id: submissionId,
        student_key: studentKey,
        student_name: studentName,
        class_code: classCode,
        test_id: testId,
        test_title: String(body?.test_title || `Speaking Mock Test ${String(testId).padStart(2, "0")}`).trim(),
        target_level: targetLevel,
        prompt_part1: String(body?.prompts?.part1 || "").slice(0, 4000),
        prompt_part2: String(body?.prompts?.part2 || "").slice(0, 4000),
        prompt_part3: String(body?.prompts?.part3 || "").slice(0, 4000),
        status: "uploading",
        created_at: nowIso,
        updated_at: nowIso
      });

      if (insErr) {
        return jsonResponse({ ok: false, error: `Lỗi tạo bản ghi nộp bài: ${insErr.message}` }, 500);
      }

      return jsonResponse({ ok: true, submission_id: submissionId, uploads });
    }

    // ========================================================================
    // ACTION 2: XÁC NHẬN NỘP BÀI (HẸN 6 TIẾNG, TRẢ VỀ NGAY — KHÔNG TỐN RAM)
    // ========================================================================
    if (action === "submit_and_grade") {
      const submissionId = String(body?.submission_id || "").trim();
      const studentName = String(body?.student_name || "").trim();
      const classCode = String(body?.class_code || "").trim().toUpperCase();
      if (!submissionId || !studentName) {
        return jsonResponse({ ok: false, error: "Thiếu submission_id hoặc tên học viên." }, 400);
      }

      const expectedKey = normalizeStudentKey(studentName, classCode);
      const { data: sub, error: subErr } = await admin
        .from("mock_speaking_submissions")
        .select("*")
        .eq("id", submissionId)
        .maybeSingle();

      if (subErr || !sub) {
        return jsonResponse({ ok: false, error: "Không tìm thấy bài nộp trên hệ thống." }, 404);
      }
      if (sub.student_key !== expectedKey) {
        return jsonResponse({ ok: false, error: "Thông tin học viên không khớp với bài nộp." }, 403);
      }

      const audioPaths = body?.audio_paths && typeof body.audio_paths === "object" ? body.audio_paths : {};
      const durations = body?.durations && typeof body.durations === "object" ? body.durations : {};
      const targetLevel = String(body?.target_level || sub.target_level || "B1").toUpperCase() === "B2" ? "B2" : "B1";

      const p1Path = String(audioPaths["1"] || audioPaths[1] || sub.audio_path_p1 || "").trim();
      const p2Path = String(audioPaths["2"] || audioPaths[2] || sub.audio_path_p2 || "").trim();
      const p3Path = String(audioPaths["3"] || audioPaths[3] || sub.audio_path_p3 || "").trim();

      if (!p1Path && !p2Path && !p3Path) {
        return jsonResponse({ ok: false, error: "Chưa tải được file ghi âm nào lên hệ thống." }, 400);
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const requestedDelayHours = Number(body?.release_delay_hours);
      const effectiveDelayHours =
        Number.isFinite(requestedDelayHours) && requestedDelayHours >= 1 && requestedDelayHours <= 24
          ? requestedDelayHours
          : RELEASE_DELAY_HOURS;
      const releaseAtIso = new Date(nowMs + effectiveDelayHours * 3600 * 1000).toISOString();

      const { error: updErr } = await admin
        .from("mock_speaking_submissions")
        .update({
          target_level: targetLevel,
          audio_path_p1: p1Path,
          audio_path_p2: p2Path,
          audio_path_p3: p3Path,
          duration_p1: Math.max(0, Math.round(Number(durations["1"] || durations[1] || 0))),
          duration_p2: Math.max(0, Math.round(Number(durations["2"] || durations[2] || 0))),
          duration_p3: Math.max(0, Math.round(Number(durations["3"] || durations[3] || 0))),
          status: "submitted",
          submitted_at: nowIso,
          release_at: releaseAtIso,
          updated_at: nowIso
        })
        .eq("id", submissionId);

      if (updErr) {
        return jsonResponse({ ok: false, error: `Lỗi xác nhận nộp bài: ${updErr.message}` }, 500);
      }

      await admin.from("mock_speaking_ai_reviews").upsert(
        {
          id: submissionId,
          submission_id: submissionId,
          student_key: sub.student_key,
          student_name: sub.student_name,
          class_code: sub.class_code || "",
          test_id: sub.test_id,
          target_level: targetLevel,
          status: "pending",
          release_at: releaseAtIso,
          retry_count: 0,
          error_message: "",
          updated_at: nowIso
        },
        { onConflict: "id" }
      );

      return jsonResponse({
        ok: true,
        submission_id: submissionId,
        status: "scheduled",
        submitted_at: nowIso,
        release_at: releaseAtIso
      });
    }

    // ========================================================================
    // ACTION 2B: CHẤM NGẦM TỪNG PART SAU KHI HỌC VIÊN NỘP (KHÔNG TRẢ REVIEW_JSON)
    // ========================================================================
    if (action === "grade_student_part") {
      if (geminiApiKeys.length === 0 && openRouterApiKeys.length === 0 && groqApiKeys.length === 0) {
        return jsonResponse({ ok: false, error: "Chưa cấu hình GEMINI_API_KEY, OPENROUTER_API_KEY hoặc GROQ_API_KEY." }, 500);
      }
      const submissionId = String(body?.submission_id || "").trim();
      const studentName = String(body?.student_name || "").trim();
      const classCode = String(body?.class_code || "").trim().toUpperCase();
      const partNum = parseInt(String(body?.part_num || "0"), 10) as 1 | 2 | 3;

      if (!submissionId || !studentName || ![1, 2, 3].includes(partNum)) {
        return jsonResponse({ ok: false, error: "Thiếu submission_id, tên học viên hoặc part_num (1-3)." }, 400);
      }

      const expectedKey = normalizeStudentKey(studentName, classCode);
      const { data: sub } = await admin.from("mock_speaking_submissions").select("*").eq("id", submissionId).maybeSingle();
      if (!sub || sub.student_key !== expectedKey) {
        return jsonResponse({ ok: false, error: "Không có quyền chấm bài nộp này." }, 403);
      }

      const { data: existingRev } = await admin
        .from("mock_speaking_ai_reviews")
        .select("*")
        .eq("submission_id", submissionId)
        .maybeSingle();

      if (existingRev && existingRev.status === "ready") {
        return jsonResponse({ ok: true, part_done: partNum, all_done: true, status: "scheduled" });
      }

      const res = await gradeOnePartOfSubmission(admin, geminiApiKeys, geminiModel, sub, existingRev || null, partNum, {
        releaseNow: false,
        resetExisting: false
      });

      if (!res.ok) {
        return jsonResponse({ ok: false, error: res.error }, res.status || 500);
      }
      // Tuyệt đối KHÔNG trả review_json về trình duyệt học viên
      return jsonResponse({
        ok: true,
        part_done: partNum,
        all_done: res.all_done,
        status: res.ai_status,
        release_at: res.release_at
      });
    }

    // ========================================================================
    // ACTION 3: HỌC VIÊN LẤY DANH SÁCH BÀI ĐÃ NỘP & BÀI SỬA (SERVER KHOÁ 6H)
    // ========================================================================
    if (action === "list_student_reviews") {
      const studentName = String(body?.student_name || "").trim();
      const classCode = String(body?.class_code || "").trim().toUpperCase();
      const filterTestId = body?.test_id ? parseInt(String(body.test_id), 10) : 0;

      if (!studentName) {
        return jsonResponse({ ok: true, items: [] });
      }

      const studentKey = normalizeStudentKey(studentName, classCode);
      let subQuery = admin
        .from("mock_speaking_submissions")
        .select("*")
        .eq("student_key", studentKey)
        .neq("status", "uploading")
        .order("submitted_at", { ascending: false })
        .limit(40);

      if (filterTestId > 0) subQuery = subQuery.eq("test_id", filterTestId);

      const [{ data: subs, error: subErr }, { data: revs }] = await Promise.all([
        subQuery,
        admin.from("mock_speaking_ai_reviews").select("*").eq("student_key", studentKey)
      ]);

      if (subErr) {
        return jsonResponse({ ok: false, error: `Lỗi đọc bài nộp: ${subErr.message}` }, 500);
      }

      const revById: Record<string, ReviewRow> = {};
      (revs || []).forEach((r: ReviewRow) => {
        if (r && r.submission_id) revById[r.submission_id] = r;
      });

      const nowMs = Date.now();
      const items = (subs || []).map((s: SubmissionRow) => {
        const rev = revById[s.id] || null;
        const relIso = (rev && rev.release_at) || s.release_at || "";
        const relMs = relIso ? new Date(relIso).getTime() : 0;
        const rjObj =
          rev && rev.review_json && typeof rev.review_json === "object"
            ? (rev.review_json as Record<string, unknown>)
            : null;
        const tOv =
          rjObj && rjObj.teacher_override && typeof rjObj.teacher_override === "object"
            ? (rjObj.teacher_override as Record<string, unknown>)
            : null;
        const tOvParts =
          tOv && tOv.parts && typeof tOv.parts === "object" ? (tOv.parts as Record<string, Record<string, unknown>>) : {};
        const hasManualContent = Boolean(
          tOv &&
            (String(tOv.overall_band || "").trim() ||
              String(tOv.overall_comment || "").trim() ||
              ["part1", "part2", "part3"].some(
                k => String(tOvParts?.[k]?.band || "").trim() || String(tOvParts?.[k]?.comment || "").trim()
              ))
        );
        // Nếu GV chọn "Không đồng ý AI" và chưa viết bài tự chấm thay thế -> khoá tuyệt đối không trả bản AI lỗi cho học viên
        const isBlockedByTeacherReject = Boolean(
          tOv && tOv.hide_ai_review === true && !hasManualContent
        );
        const isReadyAndReleased = Boolean(
          rev &&
            rev.status === "ready" &&
            rjObj &&
            !isBlockedByTeacherReject &&
            relMs > 0 &&
            relMs <= nowMs
        );
        const isNoAudio = s.status === "no_audio" || (rev && rev.status === "no_audio");

        return {
          submission_id: s.id,
          test_id: s.test_id,
          test_title: s.test_title || `Speaking Mock Test ${String(s.test_id).padStart(2, "0")}`,
          target_level: s.target_level || "B1",
          submitted_at: s.submitted_at || s.created_at || "",
          release_at: relIso,
          state: isNoAudio ? "no_audio" : isReadyAndReleased ? "ready" : "waiting",
          student_seen_at: isReadyAndReleased && rev ? rev.student_seen_at || null : null,
          teacher_score: s.teacher_score || "",
          teacher_feedback: s.teacher_feedback || "",
          has_p1: Boolean(s.audio_path_p1),
          has_p2: Boolean(s.audio_path_p2),
          has_p3: Boolean(s.audio_path_p3),
          review_json: isReadyAndReleased && rev ? sanitizeReviewForStudent(rjObj) : null
        };
      });

      return jsonResponse({ ok: true, server_time: new Date(nowMs).toISOString(), items });
    }

    // ========================================================================
    // ACTION 4: HỌC VIÊN ĐÁNH DẤU ĐÃ ĐỌC BÀI SỬA (CHỈ KHI ĐÃ TỚI HẠN 6 TIẾNG)
    // ========================================================================
    if (action === "mark_seen") {
      const submissionId = String(body?.submission_id || "").trim();
      const studentName = String(body?.student_name || "").trim();
      const classCode = String(body?.class_code || "").trim().toUpperCase();
      if (!submissionId || !studentName) {
        return jsonResponse({ ok: false, error: "Thiếu thông tin đánh dấu đã xem." }, 400);
      }
      const studentKey = normalizeStudentKey(studentName, classCode);
      const nowIso = new Date().toISOString();

      await admin
        .from("mock_speaking_ai_reviews")
        .update({ student_seen_at: nowIso })
        .eq("submission_id", submissionId)
        .eq("student_key", studentKey)
        .eq("status", "ready")
        .lte("release_at", nowIso)
        .is("student_seen_at", null);

      return jsonResponse({ ok: true });
    }

    // ========================================================================
    // ACTION 5: HÀNG ĐỢI TỰ ĐỘNG CHẤM LẠI (MỖI LẦN CHẤM 1 PART ĐỂ AN TOÀN RAM)
    // ========================================================================
    if (action === "process_queue") {
      if (geminiApiKeys.length === 0 && openRouterApiKeys.length === 0 && groqApiKeys.length === 0) {
        return jsonResponse({ ok: false, error: "Chưa cấu hình GEMINI_API_KEY, OPENROUTER_API_KEY hoặc GROQ_API_KEY." }, 500);
      }
      let isTeacher = false;
      if (!isCronCall) {
        const authCheck = await verifyTeacherFromRequest(admin, req);
        isTeacher = authCheck.isTeacher;
      }
      if (!isCronCall && !isTeacher) {
        return jsonResponse({ ok: false, error: "Chỉ hệ thống hoặc Giáo viên được chạy hàng đợi chấm bài." }, 403);
      }

      const [{ data: subs, error: subErr }, { data: revs }] = await Promise.all([
        admin
          .from("mock_speaking_submissions")
          .select("*")
          .neq("status", "uploading")
          .order("submitted_at", { ascending: false })
          .limit(80),
        admin.from("mock_speaking_ai_reviews").select("*")
      ]);

      if (subErr) {
        return jsonResponse({ ok: false, error: `Lỗi đọc hàng đợi: ${subErr.message}` }, 500);
      }

      const revById: Record<string, ReviewRow> = {};
      (revs || []).forEach((r: ReviewRow) => {
        if (r && r.submission_id) revById[r.submission_id] = r;
      });

      const nowMs = Date.now();
      const pendingList = (subs || [])
        .sort((a: SubmissionRow, b: SubmissionRow) => {
          return new Date(a.submitted_at || a.created_at || 0).getTime() - new Date(b.submitted_at || b.created_at || 0).getTime();
        })
        .filter((s: SubmissionRow) => {
          if (s.status === "no_audio") return false;
          const rev = revById[s.id];
          if (rev && (rev.status === "ready" || rev.status === "no_audio")) return false;
          if (!isTeacher && rev && (rev.retry_count || 0) >= MAX_AUTO_RETRIES) return false;
          if (!isTeacher && rev && rev.updated_at && rev.status === "error") {
            const lastMs = new Date(rev.updated_at).getTime();
            if (!isNaN(lastMs) && nowMs - lastMs < RETRY_COOLDOWN_MS) return false;
          }
          return true;
        });

      const results: Array<{ id: string; part: number; ok: boolean; all_done?: boolean; error?: string }> = [];
      // Xử lý tối đa 1 Part / 1 lượt gọi để tuyệt đối không chạm trần RAM/CPU Free Tier
      if (pendingList.length > 0) {
        const s = pendingList[0];
        const rev = revById[s.id] || null;
        const nextPart = findNextPendingPart(s, rev) || 1;
        const res = await gradeOnePartOfSubmission(admin, geminiApiKeys, geminiModel, s, rev, nextPart, {
          releaseNow: false,
          resetExisting: false
        });
        results.push({
          id: s.id,
          part: nextPart,
          ok: res.ok,
          all_done: res.ok ? res.all_done : false,
          error: res.ok ? undefined : res.error
        });
      }

      return jsonResponse({
        ok: true,
        action: "process_queue",
        pending_total: pendingList.length,
        processed: results.length,
        succeeded: results.filter(r => r.ok).length,
        failed: results.filter(r => !r.ok).length,
        results
      });
    }

    // ========================================================================
    // ACTION 5B: GIÁO VIÊN TẠO SIGNED UPLOAD URL ĐỂ CHUẨN HOÁ FILE CŨ SANG WAV 16KHZ
    // ========================================================================
    if (action === "teacher_prepare_wav_upgrade") {
      const authCheck = await verifyTeacherFromRequest(admin, req);
      if (!authCheck.isTeacher) {
        return jsonResponse({ ok: false, error: "Chỉ Giáo viên được thực hiện thao tác này." }, 403);
      }

      const submissionId = String(body?.submission_id || "").trim();
      const partNum = parseInt(String(body?.part_num || "0"), 10) as 1 | 2 | 3;
      if (!submissionId || ![1, 2, 3].includes(partNum)) {
        return jsonResponse({ ok: false, error: "Thiếu submission_id hoặc part_num (1-3)." }, 400);
      }

      const { data: sub, error: subErr } = await admin
        .from("mock_speaking_submissions")
        .select("id, audio_path_p1, audio_path_p2, audio_path_p3")
        .eq("id", submissionId)
        .maybeSingle();

      if (subErr || !sub) {
        return jsonResponse({ ok: false, error: "Không tìm thấy bài nộp." }, 404);
      }

      const oldPath = String(
        partNum === 1 ? sub.audio_path_p1 : partNum === 2 ? sub.audio_path_p2 : sub.audio_path_p3 || ""
      ).trim();
      if (!oldPath) {
        return jsonResponse({ ok: false, error: `Part ${partNum} không có file ghi âm.` }, 400);
      }

      const baseDir = oldPath.includes("/") ? oldPath.slice(0, oldPath.lastIndexOf("/")) : submissionId;
      const wavPath = `${baseDir}/part${partNum}_studio16k.wav`;
      const { data: signedData, error: signErr } = await admin.storage
        .from(AUDIO_BUCKET)
        .createSignedUploadUrl(wavPath, { upsert: true });

      if (signErr || !signedData?.signedUrl) {
        return jsonResponse(
          { ok: false, error: `Không tạo được link nâng cấp WAV: ${signErr?.message || "Storage error"}` },
          500
        );
      }

      return jsonResponse({
        ok: true,
        wav_path: wavPath,
        signedUrl: signedData.signedUrl,
        token: signedData.token
      });
    }

    // ========================================================================
    // ACTION 6: GIÁO VIÊN CHẤM TỪNG PART TRỰC TIẾP (AN TOÀN RAM/CPU)
    // ========================================================================
    if (action === "grade_now") {
      if (geminiApiKeys.length === 0 && openRouterApiKeys.length === 0 && groqApiKeys.length === 0) {
        return jsonResponse({ ok: false, error: "Chưa cấu hình GEMINI_API_KEY, OPENROUTER_API_KEY hoặc GROQ_API_KEY." }, 500);
      }
      const authCheck = await verifyTeacherFromRequest(admin, req);
      if (!authCheck.isTeacher) {
        return jsonResponse({ ok: false, error: "Chỉ Giáo viên được thực hiện thao tác này." }, 403);
      }

      const submissionId = String(body?.submission_id || "").trim();
      const releaseNow = Boolean(body?.release_now);
      const resetExisting = Boolean(body?.reset_existing);
      const requestedPart = parseInt(String(body?.part_num || "0"), 10);
      const upgradedAudioPath = String(body?.upgraded_audio_path || "").trim();
      const overrideTranscript = String(body?.override_transcript || "").trim().slice(0, 6000);

      if (!submissionId) {
        return jsonResponse({ ok: false, error: "Thiếu submission_id." }, 400);
      }

      const { data: sub, error: subErr } = await admin
        .from("mock_speaking_submissions")
        .select("*")
        .eq("id", submissionId)
        .maybeSingle();

      if (subErr || !sub) {
        return jsonResponse({ ok: false, error: "Không tìm thấy bài nộp." }, 404);
      }

      const { data: existingRev } = await admin
        .from("mock_speaking_ai_reviews")
        .select("*")
        .eq("submission_id", submissionId)
        .maybeSingle();

      const partNum = ([1, 2, 3].includes(requestedPart)
        ? requestedPart
        : findNextPendingPart(sub, resetExisting ? null : existingRev || null) || 1) as 1 | 2 | 3;

      if (
        upgradedAudioPath &&
        upgradedAudioPath.endsWith(".wav") &&
        upgradedAudioPath.includes(submissionId)
      ) {
        const col = partNum === 1 ? "audio_path_p1" : partNum === 2 ? "audio_path_p2" : "audio_path_p3";
        await admin
          .from("mock_speaking_submissions")
          .update({ [col]: upgradedAudioPath, updated_at: new Date().toISOString() })
          .eq("id", submissionId);
        (sub as Record<string, unknown>)[col] = upgradedAudioPath;
      }

      const res = await gradeOnePartOfSubmission(admin, geminiApiKeys, geminiModel, sub, existingRev || null, partNum, {
        releaseNow,
        resetExisting,
        overrideTranscript
      });

      if (!res.ok) {
        return jsonResponse({ ok: false, error: res.error }, res.status || 500);
      }

      return jsonResponse({
        ok: true,
        part_done: partNum,
        all_done: res.all_done,
        status: res.ai_status,
        release_at: res.release_at,
        review_json: res.review_json || null
      });
    }

    // ========================================================================
    // ACTION 7: TẠO GIỌNG ĐỌC MẪU TỰ NHIÊN BẰNG GEMINI STUDIO TTS
    // ========================================================================
    if (action === "tts") {
      if (geminiApiKeys.length === 0 && groqApiKeys.length === 0) {
        return jsonResponse({ ok: false, error: "Chưa cấu hình GEMINI_API_KEY hoặc GROQ_API_KEY." }, 500);
      }
      const rawText = String(body?.text || "")
        .replace(/<[^>]*>?/gm, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 1400);

      if (!rawText) {
        return jsonResponse({ ok: false, error: "Thiếu nội dung văn bản cần đọc." }, 400);
      }

      const ALLOWED_VOICES = new Set(["Aoede", "Kore", "Puck", "Leda", "Zephyr", "Fenrir", "Charon"]);
      const requestedVoice = String(body?.voice || "Aoede").trim();
      const voiceName = ALLOWED_VOICES.has(requestedVoice) ? requestedVoice : "Aoede";
      const wordCount = rawText.split(/\s+/).filter(Boolean).length;

      const ttsPrompt =
        wordCount <= 4
          ? `Pronounce the following English word or short phrase clearly and naturally with standard American pronunciation. Speak ONLY the exact text once without adding anything else:\n\n${rawText}`
          : `Read the following English speaking response aloud in a warm, natural, expressive human conversational tone with clear phrasing and natural pauses, as a friendly native English speaker in a VSTEP interview. Speak ONLY the exact text below without adding any introduction or commentary:\n\n${rawText}`;

      const ttsModels = ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts", "gemini-2.5-flash-preview-tts"];
      let lastStatus = 502;
      let lastErr = "";
      for (const apiKey of geminiApiKeys.slice(0, 3)) {
        for (const ttsModel of ttsModels) {
          const ttsEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(ttsModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
          const ttsRes = await fetch(ttsEndpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: ttsPrompt }] }],
              generationConfig: {
                responseModalities: ["AUDIO"],
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: { voiceName }
                  }
                }
              }
            }),
            signal: AbortSignal.timeout(25000)
          });

          if (ttsRes.ok) {
            const ttsJson = await ttsRes.json().catch(() => ({}));
            const ttsParts = Array.isArray(ttsJson?.candidates?.[0]?.content?.parts)
              ? ttsJson.candidates[0].content.parts
              : [];
            const inlineAudio = ttsParts.find((p: Record<string, unknown>) => p?.inlineData)?.inlineData;
            if (inlineAudio && inlineAudio.data) {
              return jsonResponse({
                ok: true,
                audio_base64: inlineAudio.data,
                mime_type: inlineAudio.mimeType || "audio/L16;codec=pcm;rate=24000"
              });
            }
          }
          lastStatus = ttsRes.status;
          lastErr = (await ttsRes.text().catch(() => "")).slice(0, 160);
          if (ttsRes.status === 400 || ttsRes.status === 401 || ttsRes.status === 403) break;
        }
        if (lastStatus === 400) break;
      }

      return jsonResponse({ ok: false, error: `Gemini TTS lỗi (${lastStatus}): ${lastErr}` }, 502);
    }

    return jsonResponse({ ok: false, error: `Action không hợp lệ: ${action}` }, 400);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Lỗi không xác định trên hệ thống chấm bài.";
    return jsonResponse({ ok: false, error: msg }, 500);
  }
});
