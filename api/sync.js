import Redis from "ioredis";
import crypto from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import { detectPlatform, parseClient, parseBuildFromSub, normalizeBuild } from "./device-utils.js";

let redis;
function getRedis() {
  if (!redis) {
    redis = new Redis(process.env.REDIS_URL, {
      connectTimeout: 3000,
      maxRetriesPerRequest: 1,
      retryStrategy(times) {
        if (times > 2) return null;
        return Math.min(times * 200, 1000);
      },
    });
    redis.on("error", () => {});
  }
  return redis;
}

const TOKEN_SECRET = process.env.TOKEN_SECRET || "piskovpn-secret-key-change-me";

function verifyToken(token) {
  try {
    const decoded = Buffer.from(token, "base64").toString();
    const parts = decoded.split(":");
    if (parts.length < 3) return false;
    const hmac = parts.pop();
    const payload = parts.join(":");
    const expected = crypto.createHmac("sha256", TOKEN_SECRET).update(payload).digest("hex");
    return hmac === expected;
  } catch { return false; }
}

function parseCookies(req) {
  const obj = {};
  const header = req.headers.cookie || "";
  header.split(";").forEach(c => {
    const [k, ...v] = c.trim().split("=");
    if (k) obj[k.trim()] = decodeURIComponent(v.join("="));
  });
  return obj;
}

function isAuthed(req) {
  const cookies = parseCookies(req);
  return cookies.auth_token && verifyToken(cookies.auth_token);
}

function formatRemarkForHapp(rawRemark, protocol = "", countryCounters = {}) {
  let remark = (rawRemark || "").trim();
  try {
    if (/%[0-9A-Fa-f]{2}/.test(remark)) remark = decodeURIComponent(remark).trim();
  } catch {}
  let lower = remark.toLowerCase();

  // Исключаем cyberportal и "Ближайший домик"
  if (lower.includes("cyberportal") || /ближайший[\s\-_]+домик/i.test(remark)) {
    return null;
  }

  // Вырезаем t.me/rjsxrd и @rjsxrd из названия, а пустые/рекламные строки без названия пропускаем
  if (/(?:t\.me\/|@)?rjsxrd/i.test(remark)) {
    remark = remark
      .replace(/(?:https?:\/\/)?(?:t\.me\/|@)rjsxrd(?:\/[^\s)\]|,]*)?/gi, "")
      .replace(/\brjsxrd\b/gi, "")
      .replace(/\(\s*\)|\[\s*\]/g, "")
      .replace(/([|•·])(?:\s*[|•·])+/g, "$1")
      .replace(/^\s*[|\-–—•·:\/,]+\s*|\s*[|\-–—•·:\/,]+\s*$/g, "")
      .replace(/\s{2,}/g, " ")
      .trim();
    if (!remark || (!/[\p{L}\p{N}]/u.test(remark) && !/([\uD83C][\uDDE6-\uDDFF]){2}/.test(remark))) {
      return null;
    }
    lower = remark.toLowerCase();
  }

  // Исключаем серверы с иероглифами / арабской вязью и др. (например, 斯联邦_120215244)
  if (/[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF\u0590-\u05FF\u0E00-\u0E7F]/.test(remark)) {
    return null;
  }

  // Исключаем рекламные серверы, Telegram-каналы, ботов и чужие ссылки (например, Бесплатный VPN tg:VLESSFORU)
  if (
    /t\.me\/|telegram|телеграм|телега|vlessforu|бесплатн|free\s*vpn|freevpn|vpn\s*free|канал|channel|подписк|subscribe|купить|реклам|промо|promo|скидк|раздач|поддержк|support|инструкц|https?:\/\//i.test(remark) ||
    /(?:^|[\s|•·(\[\-:,])(?:tg|тг)(?:[\s:@\/\-]|$)/i.test(remark) ||
    /@[a-z0-9_]{3,}/i.test(remark) ||
    /(?:^|[\s_\-|•·(\[])(?:bot|бот)(?:$|[\s_\-|•·)\]])|_bot\b/i.test(remark) ||
    /\b(?:www\.)?[a-z0-9-]{2,}\.(?:ru|com|net|org|me|xyz|io|store|shop|pro|site|top|vip|cc|su|pw|gg|info|biz|club|online|space|fun|cloud|app|dev|link|click)\b/i.test(remark)
  ) {
    return null;
  }

  // Исключаем пустые/чисто цифровые мусорные названия без букв и флагов (до очистки брендов)
  if (/^[\d_\-\s.#|•·:\/,]+$/.test(remark)) {
    return null;
  }

  // Стираем упоминания сторонних VPN (AetrisVPN и др.), РосТуннель и Anycast-IP из названия
  let brandStripped = false;
  const brandPatterns = [
    /aetris(?:[\s\-_]*vpn)?/gi,
    /рос[\s\-_]*туннел[а-яё]*/gi,
    /ros[\s\-_]*tunnel[a-z]*/gi,
    /anycast(?:[\s\-_]*ip)?/gi,
    /(?<![a-zа-яё0-9])[a-zа-яё0-9_-]*vpn(?![a-zа-яё0-9])/gi,
  ];
  for (const re of brandPatterns) {
    const next = remark.replace(re, "");
    if (next !== remark) {
      brandStripped = true;
      remark = next;
    }
  }
  if (brandStripped) {
    remark = remark
      .replace(/\(\s*\)|\[\s*\]/g, "")
      .replace(/\(\s+/g, "(")
      .replace(/\s+\)/g, ")")
      .replace(/([|•·])(?:\s*[|•·])+/g, "$1")
      .replace(/^\s*[|\-–—•·:\/,]+\s*|\s*[|\-–—•·:\/,]+\s*$/g, "")
      .replace(/^[⚡🌐\s]+(?=([\uD83C][\uDDE6-\uDDFF]){2})/, "")
      .replace(/\s{2,}/g, " ")
      .trim();
    if (/^\([^()]+\)$/.test(remark)) {
      remark = remark.slice(1, -1).trim();
    }
    lower = remark.toLowerCase();
  }

  // Если уже сформировано
  if (remark.includes("Обход белых списков")) {
    return remark;
  }
  if (remark.includes("Обход блокировок")) {
    return remark.replace("Обход блокировок", "Обход белых списков");
  }

  // Исключаем разделители и текстовые баннеры
  if (lower.includes("глушат") || lower.includes("моб. интернет")) {
    return null;
  }

  const isHysteria = /hysteria|hy2/i.test(remark) || /hysteria/i.test(protocol);
  const hysteriaSuffix = isHysteria ? " (Hysteria 2)" : "";

  // Исключаем Автовыбор / Авто-выбор полностью
  if (lower.includes("fastest") || lower.includes("автовыбор") || lower.includes("авто-выбор") || lower.includes("авто выбор") || (lower.includes("🇪🇺") && lower.includes("авто"))) {
    return null;
  }

  // Игровой сервер (обычно Hysteria 2)
  if (lower.includes("игров")) {
    return `🎮 ⚡ Игровой сервер${hysteriaSuffix}`;
  }

  // Обход белых списков
  if (lower.includes("обход")) {
    let flag = "🛡️";
    let country = "";
    if (lower.includes("швейцар") || lower.includes("🇨🇭") || lower.includes("switz")) { flag = "🇨🇭"; country = "Швейцария"; }
    else if (lower.includes("франц") || lower.includes("🇫🇷") || lower.includes("france")) { flag = "🇫🇷"; country = "Франция"; }
    else if (lower.includes("герман") || lower.includes("🇩🇪") || lower.includes("germany")) { flag = "🇩🇪"; country = "Германия"; }
    else if (lower.includes("нидерланд") || lower.includes("🇳🇱") || lower.includes("nether")) { flag = "🇳🇱"; country = "Нидерланды"; }
    else if (lower.includes("росси") || lower.includes("🇷🇺") || lower.includes("russia")) { flag = "🇷🇺"; country = "Россия"; }
    else if (lower.includes("🇸🇴")) { flag = "🇸🇴"; }
    else {
      const fMatch = remark.match(/([\uD83C][\uDDE6-\uDDFF]){2}/);
      if (fMatch) flag = fMatch[0];
    }

    if (flag === "🇸🇴" && (lower.includes("авто-обход") || lower.includes("автообход"))) {
      return "🇸🇴 🛡️ Авто-обход" + hysteriaSuffix;
    }

    const numMatch = remark.match(/(?:#|№|\[)?\s*(\d+(?:\.\d+)?)(?:\])?/);
    const num = numMatch ? "#" + numMatch[1] : "";
    const countryWithNum = [country, num].filter(Boolean).join(" ");
    const namePart = countryWithNum ? " (" + countryWithNum + ")" : (num ? " " + num : "");
    return flag + " 🛡️ Обход белых списков" + namePart + hysteriaSuffix;
  }

  // Белые списки: нумеруем в формате [1], [2], [3]...
  if (lower.includes("белые списки") || lower.includes("белый список")) {
    const countKey = `🇷🇺_Белые списки_${isHysteria ? "hy2" : ""}`;
    countryCounters[countKey] = (countryCounters[countKey] || 0) + 1;
    const currentCount = countryCounters[countKey];
    return `🇷🇺 ⚡ Белые списки [${currentCount}]${hysteriaSuffix}`;
  }

  // Только Torrent
  if (lower.includes("torrent") || lower.includes("торрент")) {
    return "🇳🇱 ⚡ Только Torrent";
  }

  // Извлекаем явный номер сервера, если указан (#2, [2], №2, - 2, 2)
  // Предварительно отсекаем слово "hysteria 2", чтобы цифра 2 из протокола не воспринималась как номер сервера
  const cleanedForNum = remark.replace(/[·•\-–—]?\s*hysteria\s*2?/gi, "").trim();
  let explicitNum = null;
  const numMatch = cleanedForNum.match(/(?:#|№|\[)\s*(\d+)\s*\]?\s*$/i) || cleanedForNum.match(/(?:\s|-)\s*(\d+)\s*$/);
  if (numMatch) {
    const parsed = parseInt(numMatch[1], 10);
    if (!isNaN(parsed) && parsed > 1) {
      explicitNum = parsed;
    }
  }

  const isGrpc = /grpc/i.test(remark);
  const grpcSuffix = isGrpc ? " (gRPC)" : "";
  const isLte = /(?:^|[^a-zа-яё])lte(?:$|[^a-zа-яё])/i.test(remark);
  const lteSuffix = isLte ? " (LTE)" : "";

  // Словарь стран (английские и русские названия)
  const countries = [
    { match: ["germany", "герман"], flag: "🇩🇪", name: "Германия" },
    { match: ["france", "франц"], flag: "🇫🇷", name: "Франция" },
    { match: ["netherlands", "нидерланд", "holland"], flag: "🇳🇱", name: "Нидерланды" },
    { match: ["estonia", "эстон"], flag: "🇪🇪", name: "Эстония" },
    { match: ["poland", "польш"], flag: "🇵🇱", name: "Польша" },
    { match: ["finland", "финлянд"], flag: "🇫🇮", name: "Финляндия" },
    { match: ["uk", "united kingdom", "britain", "великобрит", "англи"], flag: "🇬🇧", name: "Великобритания" },
    { match: ["usa", "united states", "сша", "америк"], flag: "🇺🇸", name: "США" },
    { match: ["norway", "норвег"], flag: "🇳🇴", name: "Норвегия" },
    { match: ["sweden", "швеци"], flag: "🇸🇪", name: "Швеция" },
    { match: ["japan", "япон"], flag: "🇯🇵", name: "Япония" },
    { match: ["turkey", "турци"], flag: "🇹🇷", name: "Турция" },
    { match: ["kazakhstan", "казахстан"], flag: "🇰🇿", name: "Казахстан" },
    { match: ["russia", "росси", "москв"], flag: "🇷🇺", name: "Москва" },
    { match: ["switzerland", "швейцар"], flag: "🇨🇭", name: "Швейцария" },
    { match: ["spain", "испан"], flag: "🇪🇸", name: "Испания" },
    { match: ["italy", "итали"], flag: "🇮🇹", name: "Италия" },
    { match: ["singapore", "сингапур"], flag: "🇸🇬", name: "Сингапур" },
    { match: ["lithuania", "литв"], flag: "🇱🇹", name: "Литва" },
  ];

  for (const c of countries) {
    if (c.match.some((m) => lower.includes(m))) {
      const countKey = `${c.flag}_${c.name}_${isLte ? "lte" : ""}_${isGrpc ? "grpc" : ""}_${isHysteria ? "hy2" : ""}`;
      let numSuffix = "";
      if (explicitNum) {
        countryCounters[countKey] = Math.max(countryCounters[countKey] || 0, explicitNum);
        numSuffix = ` [${explicitNum}]`;
      } else {
        countryCounters[countKey] = (countryCounters[countKey] || 0) + 1;
        const currentCount = countryCounters[countKey];
        numSuffix = currentCount > 1 ? ` [${currentCount}]` : "";
      }
      return `${c.flag} ⚡ ${c.name}${numSuffix}${lteSuffix}${grpcSuffix}${hysteriaSuffix}`;
    }
  }

  // Универсальное форматирование для любых других стран с флагом
  const flagMatch = remark.match(/^([\uD83C][\uDDE6-\uDDFF]){2}/);
  if (flagMatch) {
    const flag = flagMatch[0];
    let rest = remark.slice(flag.length).trim();
    rest = rest
      .replace(/⚡?\s*grpc/gi, "")
      .replace(/[·•\-–—]?\s*hysteria\s*2?/gi, "")
      .replace(/(?:#|№|\[|\s|-)\s*\d+\s*\]?\s*$/i, "")
      .replace(/^\s*[|\-–—•·:\/,]+\s*|\s*[|\-–—•·:\/,]+\s*$/g, "")
      .trim();

    if (!rest) {
      const flagFallbackNames = {
        "🇩🇪": "Германия", "🇫🇷": "Франция", "🇳🇱": "Нидерланды", "🇪🇪": "Эстония",
        "🇵🇱": "Польша", "🇫🇮": "Финляндия", "🇬🇧": "Великобритания", "🇺🇸": "США",
        "🇳🇴": "Норвегия", "🇸🇪": "Швеция", "🇯🇵": "Япония", "🇹🇷": "Турция",
        "🇰🇿": "Казахстан", "🇷🇺": "Москва", "🇨🇭": "Швейцария", "🇪🇸": "Испания",
        "🇮🇹": "Италия", "🇸🇬": "Сингапур", "🇱🇹": "Литва", "🇧🇬": "Болгария",
        "🇨🇿": "Чехия", "🇷🇸": "Сербия", "🇦🇹": "Австрия", "🇧🇪": "Бельгия",
        "🇨🇦": "Канада", "🇩🇰": "Дания", "🇭🇰": "Гонконг", "🇭🇺": "Венгрия",
        "🇮🇪": "Ирландия", "🇱🇻": "Латвия", "🇲🇩": "Молдова", "🇵🇹": "Португалия",
        "🇷🇴": "Румыния", "🇸🇰": "Словакия", "🇺🇦": "Украина", "🇦🇪": "ОАЭ",
      };
      rest = flagFallbackNames[flag] || "Сервер";
    }

    const countKey = `${flag}_${rest}_${isGrpc ? "grpc" : ""}_${isHysteria ? "hy2" : ""}`;
    let numSuffix = "";
    if (explicitNum) {
      countryCounters[countKey] = Math.max(countryCounters[countKey] || 0, explicitNum);
      numSuffix = ` [${explicitNum}]`;
    } else {
      countryCounters[countKey] = (countryCounters[countKey] || 0) + 1;
      const currentCount = countryCounters[countKey];
      numSuffix = currentCount > 1 ? ` [${currentCount}]` : "";
    }

    if (/^[🛡️🔄⚡]/.test(rest)) {
      return `${flag} ${rest}${numSuffix}${grpcSuffix}${hysteriaSuffix}`.trim();
    }
    return `${flag} ⚡ ${rest}${numSuffix}${grpcSuffix}${hysteriaSuffix}`.trim();
  }

  // Если после стирания названия VPN/Anycast-IP не осталось имени страны — выдаём чистое имя Сервер
  if (brandStripped) {
    const cleanedRest = remark
      .replace(/⚡?\s*grpc/gi, "")
      .replace(/[·•\-–—]?\s*hysteria\s*2?/gi, "")
      .replace(/(?:#|№|\[)?\s*\d+\s*\]?/g, "")
      .replace(/[🌐⚡🛡️🔄|\-–—•·:\/,\s]/g, "")
      .trim();
    if (!cleanedRest) {
      const countKey = `🌐_Сервер_${isGrpc ? "grpc" : ""}_${isHysteria ? "hy2" : ""}`;
      let numSuffix = "";
      if (explicitNum) {
        countryCounters[countKey] = Math.max(countryCounters[countKey] || 0, explicitNum);
        numSuffix = ` [${explicitNum}]`;
      } else {
        countryCounters[countKey] = (countryCounters[countKey] || 0) + 1;
        const currentCount = countryCounters[countKey];
        numSuffix = currentCount > 1 ? ` [${currentCount}]` : "";
      }
      return `🌐 ⚡ Сервер${numSuffix}${grpcSuffix}${hysteriaSuffix}`.trim();
    }
  }

  // Исключаем нераспознанные технические ID-названия вида xxx_120215244
  if (/_\d{5,}|^\d{5,}/.test(remark)) {
    return null;
  }

  return `🌐 ⚡ ${remark}${hysteriaSuffix}`.trim();
}

const backupCountryMap = {
  "vk": { flag: "🇷🇺", name: "Россия" },
  "beget": { flag: "🇷🇺", name: "Россия" },
  "timeweb": { flag: "🇷🇺", name: "Россия" },
  "russia": { flag: "🇷🇺", name: "Россия" },
  "bulgaria": { flag: "🇧🇬", name: "Болгария" },
  "switzerland": { flag: "🇨🇭", name: "Швейцария" },
  "czechia": { flag: "🇨🇿", name: "Чехия" },
  "germany": { flag: "🇩🇪", name: "Германия" },
  "estonia": { flag: "🇪🇪", name: "Эстония" },
  "finland": { flag: "🇫🇮", name: "Финляндия" },
  "france": { flag: "🇫🇷", name: "Франция" },
  "united kingdom": { flag: "🇬🇧", name: "Великобритания" },
  "uk": { flag: "🇬🇧", name: "Великобритания" },
  "the netherlands": { flag: "🇳🇱", name: "Нидерланды" },
  "netherlands": { flag: "🇳🇱", name: "Нидерланды" },
  "poland": { flag: "🇵🇱", name: "Польша" },
  "serbia": { flag: "🇷🇸", name: "Сербия" },
  "sweden": { flag: "🇸🇪", name: "Швеция" },
  "united states": { flag: "🇺🇸", name: "США" },
  "usa": { flag: "🇺🇸", name: "США" },
};

function formatBackupRemark(originalRemark, countryCounters) {
  let rem = (originalRemark || "").trim();
  try { rem = decodeURIComponent(rem); } catch {}

  const lower = rem.toLowerCase();

  // Если сервер из источника CYBERPORTAL
  if (lower.includes("cyberportal")) {
    const countKey = "🇷🇺_Сервер";
    countryCounters[countKey] = (countryCounters[countKey] || 0) + 1;
    const num = countryCounters[countKey];
    return `🇷🇺 🛡️ Резервный обход (Сервер #${num})`;
  }

  const flagMatch = rem.match(/^([\uD83C][\uDDE6-\uDDFF]){2}/);
  let flag = flagMatch ? flagMatch[0] : "";

  let text = rem;
  if (flag) text = text.slice(flag.length).trim();
  text = text.replace(/—?\s*#\d+.*$/i, "").trim();

  const lowerText = text.toLowerCase();
  let countryName = "Сервер";

  for (const [key, val] of Object.entries(backupCountryMap)) {
    if (lowerText === key || lowerText.includes(key)) {
      if (!flag) flag = val.flag;
      countryName = val.name;
      break;
    }
  }

  if (!flag) flag = "🌐";

  const countKey = `${flag}_${countryName}`;
  countryCounters[countKey] = (countryCounters[countKey] || 0) + 1;
  const num = countryCounters[countKey];

  return `${flag} 🛡️ Резервный обход (${countryName} #${num})`;
}

function hasLteMention(remark, item = null) {
  const parts = [
    remark,
    item?.remark,
    item?.address,
    item?.params?.sni,
    item?.params?.host,
    item?.params?.path,
    item?.params?.serviceName,
  ].filter(Boolean);
  if (!parts.length) return false;
  return /(?:^|[^a-zа-яё])lte(?:$|[^a-zа-яё])/i.test(parts.join(" "));
}

function getServerPriority(remark, item = null) {
  const lower = (remark || "").toLowerCase();
  if (lower.includes("резервный обход")) return 10;
  if (lower.includes("обход") || (lower.includes("🛡️") && !lower.includes("резервный"))) return 0;
  if (lower.includes("авто-выбор") || lower.includes("автовыбор") || lower.includes("🔄")) return 1;
  if (lower.includes("белые списки") || lower.includes("белый список") || hasLteMention(remark, item)) return 2;
  return 3;
}

function parseSingleVless(line) {
  try {
    const u = new URL(line);
    const remark = decodeURIComponent(u.hash.slice(1));
    return {
      url: line,
      protocol: u.protocol.replace(":", ""),
      address: u.hostname,
      port: u.port || "443",
      uuid: u.username,
      remark,
      params: Object.fromEntries(u.searchParams.entries()),
    };
  } catch {
    return null;
  }
}

function parseVlessLinks(rawText) {
  if (!rawText || typeof rawText !== "string") return [];
  let text = rawText.trim();
  if (!text.includes("://")) {
    try {
      text = Buffer.from(text, "base64").toString("utf8");
    } catch {}
  }
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  return lines.map(parseSingleVless).filter(Boolean);
}

function hysteriaToUri(proxy, remark) {
  const settings = proxy.settings || {};
  const ss = proxy.streamSettings || {};
  const hy = ss.hysteriaSettings || {};
  const server = Array.isArray(settings.servers) ? settings.servers[0] : settings;
  if (!server?.address) return null;

  const address = server.address;
  const port = server.port || 443;
  const auth = hy.auth || server.auth || server.password || settings.auth || settings.password || "";
  const tls = ss.tlsSettings || {};

  const params = new URLSearchParams();
  if (tls.serverName || server.sni) params.set("sni", tls.serverName || server.sni);
  if (tls.fingerprint) params.set("fp", tls.fingerprint);
  if (Array.isArray(tls.alpn) && tls.alpn.length) params.set("alpn", tls.alpn.join(","));
  if (tls.allowInsecure) params.set("insecure", "1");

  const masks = Array.isArray(ss.finalmask?.udp) ? ss.finalmask.udp : [];
  const salamander = masks.find((m) => m?.type === "salamander" && m.settings?.password);
  if (salamander) {
    params.set("obfs", "salamander");
    params.set("obfs-password", salamander.settings.password);
  }

  const qs = params.toString();
  return `hysteria2://${auth}@${address}:${port}${qs ? "?" + qs : ""}#${encodeURIComponent(remark)}`;
}

function jsonToVless(cfg) {
  if (!cfg || typeof cfg !== "object") return null;
  const remark = cfg.remarks || "";
  const proxy = (cfg.outbounds || []).find((o) => o.tag === "proxy")
    || (cfg.outbounds || []).find((o) => o.protocol === "vless" && o.settings?.vnext?.[0]?.users?.[0]?.id)
    || (cfg.outbounds || []).find((o) => o.protocol === "hysteria" || o.protocol === "hysteria2")
    || cfg.outbounds?.[0];
  if (!proxy) return null;

  // Hysteria 2 outbound (Xray: protocol "hysteria" + version 2)
  if (proxy.protocol === "hysteria" || proxy.protocol === "hysteria2") {
    return hysteriaToUri(proxy, remark);
  }

  const vnext = proxy.settings?.vnext?.[0];
  if (!vnext) return null;
  const user = vnext.users?.[0];
  if (!user) return null;

  const uuid = user.id;
  const address = vnext.address;
  const port = vnext.port || 443;
  const encryption = user.encryption || "none";
  const flow = user.flow || "";

  const ss = proxy.streamSettings || {};
  const network = ss.network || "tcp";
  const security = ss.security || "none";

  const params = new URLSearchParams();
  if (encryption && encryption !== "none") params.set("encryption", encryption);
  else params.set("encryption", "none");
  if (flow) params.set("flow", flow);

  params.set("type", network);

  if (network === "grpc") {
    const grpc = ss.grpcSettings || {};
    params.set("mode", grpc.mode ? "multi" : "gun");
    if (grpc.serviceName) params.set("serviceName", grpc.serviceName);
    if (grpc.authority) params.set("authority", grpc.authority);
  } else if (network === "ws") {
    const ws = ss.wsSettings || {};
    if (ws.path) params.set("path", ws.path);
    if (ws.headers?.Host) params.set("host", ws.headers.Host);
  } else if (network === "xhttp") {
    const xhttp = ss.xhttpSettings || {};
    if (xhttp.path) params.set("path", xhttp.path);
    if (xhttp.host) params.set("host", xhttp.host);
    if (xhttp.mode) params.set("mode", xhttp.mode);
    if (xhttp.extra) params.set("extra", typeof xhttp.extra === "object" ? JSON.stringify(xhttp.extra) : xhttp.extra);
  }

  if (security === "reality") {
    params.set("security", "reality");
    const real = ss.realitySettings || {};
    if (real.serverName) params.set("sni", real.serverName);
    if (real.fingerprint) params.set("fp", real.fingerprint);
    if (real.publicKey) params.set("pbk", real.publicKey);
    if (real.shortId) params.set("sid", real.shortId);
    if (real.spiderX) params.set("spx", real.spiderX);
  } else if (security === "tls") {
    params.set("security", "tls");
    const tls = ss.tlsSettings || {};
    if (tls.serverName) params.set("sni", tls.serverName);
    if (tls.fingerprint) params.set("fp", tls.fingerprint);
    if (tls.alpn && Array.isArray(tls.alpn)) params.set("alpn", tls.alpn.join(","));
  }

  const hash = encodeURIComponent(remark);
  const qs = params.toString();
  return `${proxy.protocol || "vless"}://${uuid}@${address}:${port}${qs ? "?" + qs : ""}#${hash}`;
}

function convertVlessToJson(vlessItems) {
  return vlessItems.map((item) => {
    const params = item.params || {};

    if (item.protocol === "hysteria2" || item.protocol === "hysteria") {
      const streamSettings = {
        network: "hysteria",
        security: "tls",
        hysteriaSettings: {
          version: 2,
          auth: item.uuid || "",
        },
        tlsSettings: {
          allowInsecure: params.insecure === "1",
          serverName: params.sni || item.address,
          fingerprint: params.fp || "chrome",
          alpn: params.alpn ? params.alpn.split(",") : ["h3"],
        },
      };

      if (params.obfs === "salamander" && params["obfs-password"]) {
        streamSettings.finalmask = {
          udp: [
            {
              type: "salamander",
              settings: { password: params["obfs-password"] },
            },
          ],
        };
      }

      return {
        remarks: item.remark,
        outbounds: [
          {
            tag: "proxy",
            protocol: "hysteria",
            settings: {
              address: item.address,
              port: parseInt(item.port, 10) || 443,
              version: 2,
            },
            streamSettings,
          },
        ],
      };
    }

    const streamSettings = {
      network: params.type || "tcp",
      security: params.security || "none",
    };

    if (params.security === "reality") {
      streamSettings.realitySettings = {
        show: false,
        publicKey: params.pbk || "",
        fingerprint: params.fp || "chrome",
        serverName: params.sni || item.address,
        shortId: params.sid || "",
        spiderX: params.spx || "/",
      };
    } else if (params.security === "tls") {
      streamSettings.tlsSettings = {
        allowInsecure: false,
        serverName: params.sni || item.address,
        fingerprint: params.fp || "chrome",
        alpn: params.alpn ? params.alpn.split(",") : undefined,
      };
    }

    if (params.type === "grpc") {
      streamSettings.grpcSettings = {
        serviceName: params.serviceName || params.path || "",
        multiMode: params.mode === "multi",
      };
    } else if (params.type === "ws") {
      streamSettings.wsSettings = {
        path: params.path || "/",
        headers: { Host: params.host || params.sni || item.address },
      };
    } else if (params.type === "xhttp") {
      let extra = undefined;
      if (params.extra) {
        try { extra = typeof params.extra === "string" ? JSON.parse(params.extra) : params.extra; } catch {}
      }
      streamSettings.xhttpSettings = {
        path: params.path || "/",
        host: params.host || params.sni || item.address,
        mode: params.mode || "packet-up",
        ...(extra ? { extra } : {}),
      };
    }

    return {
      remarks: item.remark,
      outbounds: [
        {
          tag: "proxy",
          protocol: item.protocol,
          settings: {
            vnext: [
              {
                address: item.address,
                port: parseInt(item.port, 10) || 443,
                users: [
                  {
                    id: item.uuid,
                    encryption: params.encryption || "none",
                    flow: params.flow || undefined,
                    level: 0,
                  },
                ],
              },
            ],
          },
          streamSettings,
        },
      ],
    };
  });
}

async function pushToGithub(path, content, ghToken, repo) {
  if (!ghToken) return { ok: false, error: "GITHUB_TOKEN не настроен" };
  try {
    const apiUrl = `https://api.github.com/repos/${repo}/contents/${path}`;
    const getResp = await fetch(apiUrl, {
      headers: { Authorization: `Bearer ${ghToken}`, "User-Agent": "PiskoVPN-Sync" },
    });
    let sha = undefined;
    if (getResp.ok) {
      const fileData = await getResp.json();
      sha = fileData.sha;
    }

    const putPayload = {
      message: `Update ${path} via Sync tool`,
      content: Buffer.from(content, "utf8").toString("base64"),
    };
    if (sha) putPayload.sha = sha;

    const putResp = await fetch(apiUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${ghToken}`,
        "User-Agent": "PiskoVPN-Sync",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(putPayload),
    });
    const putData = await putResp.json();
    return putResp.ok ? { ok: true, commit: putData.commit?.sha?.slice(0, 7) } : { ok: false, error: putData.message };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export default async function handler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const action = url.searchParams.get("action");

  if (!isAuthed(req)) {
    if (req.method === "POST") return res.status(401).json({ error: "Unauthorized" });
    return res.status(401).send(`
      <!DOCTYPE html><html><head><meta charset="utf-8"><title>PiskoVPN · Авторизация</title>
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@500;600;700;800&display=swap" rel="stylesheet">
      <style>body{background:#050508;color:#f1f5f9;font-family:'Plus Jakarta Sans',sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;}
      .box{background:#0e1017;padding:36px;border-radius:20px;border:1px solid #1e2235;text-align:center;width:340px;box-shadow:0 20px 40px -15px rgba(0,0,0,0.7);}
      .lock-icon{width:48px;height:48px;border-radius:14px;background:rgba(139,92,246,0.15);border:1px solid rgba(139,92,246,0.3);display:inline-flex;align-items:center;justify-content:center;color:#c4b5fd;margin-bottom:16px;}
      h2{font-size:18px;font-weight:800;margin-bottom:8px;}
      p{color:#64748b;font-size:13px;margin-bottom:24px;line-height:1.5;}
      a{background:linear-gradient(135deg,#8b5cf6,#6366f1);color:#fff;text-decoration:none;font-weight:700;font-size:13px;padding:10px 20px;border-radius:10px;display:inline-block;transition:all 0.2s;}
      a:hover{filter:brightness(1.15);transform:translateY(-1px);}</style></head>
      <body><div class="box">
        <div class="lock-icon">
          <svg style="width:24px;height:24px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
        </div>
        <h2>Требуется вход</h2>
        <p>Войдите в панель управления для доступа к сверке конфигураций</p>
        <a href="/stats">Перейти к авторизации →</a>
      </div></body></html>
    `);
  }

  // API Action: Сверить конфиги
  if (req.method === "POST" && action === "fetch") {
    try {
      const { upstreamUrl, backupUrl, customHeaders } = req.body || {};
      const targetUrl = (upstreamUrl || "").trim() || "https://mydomik.online/s/Vn1Gepxb08";
      const targetBackupUrl = (backupUrl !== undefined ? backupUrl : "https://raw.githubusercontent.com/whoahaow/rjsxrd/refs/heads/main/githubmirror/bypass/bypass-all.txt").trim();

      const headers = {
        "User-Agent": "Happ/3.3.6/Windows/2607171516500",
        "x-hwid": "2607171516500",
        ...(customHeaders || {}),
      };

      const t0 = Date.now();
      const resp = await fetch(targetUrl, { headers, signal: AbortSignal.timeout(6000) });
      const fetchTime = Date.now() - t0;

      if (!resp.ok) {
        return res.status(400).json({ error: `Ошибка источника: HTTP ${resp.status} ${resp.statusText}` });
      }

      const rawSub = await resp.text();
      let upstreamItems = [];
      const trimmedSub = rawSub.trim();
      let isJsonArray = false;
      let jsonItems = null;

      try {
        if (trimmedSub.startsWith("[") && trimmedSub.endsWith("]")) {
          jsonItems = JSON.parse(trimmedSub);
          if (Array.isArray(jsonItems)) isJsonArray = true;
        }
      } catch {}

      if (isJsonArray && jsonItems) {
        const skipped = [];
        upstreamItems = jsonItems.map((cfg) => {
          const vlessUrl = jsonToVless(cfg);
          if (!vlessUrl) {
            skipped.push(cfg?.remarks || cfg?.outbounds?.[0]?.protocol || "unknown");
            return null;
          }
          const parsed = parseSingleVless(vlessUrl);
          if (!parsed) return null;
          return {
            ...parsed,
            rawJson: cfg,
          };
        }).filter(Boolean);
        if (skipped.length) {
          console.warn("[SYNC] Пропущены неподдерживаемые конфиги:", skipped.join(", "));
        }
      } else {
        let decodedSub = rawSub;
        if (!rawSub.includes("://")) {
          try { decodedSub = Buffer.from(rawSub, "base64").toString("utf8"); } catch {}
        }

        if (decodedSub.includes("App not supported")) {
          return res.status(400).json({ error: "Источник отклонил запрос: App not supported. Проверьте заголовки/HWID." });
        }

        upstreamItems = parseVlessLinks(decodedSub);
      }

      // Исключаем из основного источника записи с упоминанием cyberportal и "Ближайший домик"
      upstreamItems = upstreamItems.filter((up) => {
        const remarkStr = up.remark || "";
        const rawUrl = up.url || "";
        let decodedUrl = rawUrl;
        try { decodedUrl = decodeURIComponent(rawUrl); } catch {}
        return !/cyberportal|ближайший[\s\-_]+домик/i.test(`${remarkStr} ${rawUrl} ${decodedUrl}`);
      });

      // Fetch backup source if provided
      let backupItems = [];
      if (targetBackupUrl) {
        try {
          const bResp = await fetch(targetBackupUrl, { signal: AbortSignal.timeout(8000) });
          if (bResp.ok) {
            const bRaw = await bResp.text();
            backupItems = parseVlessLinks(bRaw);
          }
        } catch (e) {
          console.error("Backup fetch failed:", e.message);
        }
      }

      // Фильтруем: извлекаем только конфигурации CYBERPORTAL
      if (backupItems.some((b) => /cyberportal/i.test(b.remark || "") || /cyberportal/i.test(b.url || ""))) {
        backupItems = backupItems.filter((b) => /cyberportal/i.test(b.remark || "") || /cyberportal/i.test(b.url || ""));
      }

      if (!upstreamItems.length && !backupItems.length) {
        return res.status(400).json({ error: "В ответе источников не найдено рабочих ссылок (VLESS / Hysteria 2)." });
      }

      // Форматируем основной источник и сортируем: Обходы (0) -> Автовыбор (1) -> Обычные (2, 3)
      const mainCountryCounters = {};
      const processedMain = upstreamItems
        .map((up) => {
          const formattedRemark = formatRemarkForHapp(up.remark, up.protocol, mainCountryCounters);
          if (!formattedRemark) return null;
          return { ...up, formattedRemark };
        })
        .filter(Boolean);

      processedMain.sort((a, b) => {
        const pa = getServerPriority(a.formattedRemark, a);
        const pb = getServerPriority(b.formattedRemark, b);
        if (pa !== pb) return pa - pb;
        return 0;
      });

      // Форматируем резервный источник: flag 🛡️ Резервный обход (Страна #1.2.3...)
      const countryCounters = {};
      const processedBackup = backupItems
        .map((b) => {
          const formattedRemark = formatBackupRemark(b.remark, countryCounters);
          if (!formattedRemark) return null;
          return { ...b, formattedRemark };
        })
        .filter(Boolean);

      // Резервные обходы идут строго в самом низу после всех основных серверов
      const allUpstream = [...processedMain, ...processedBackup];

      const r = getRedis();
      const { getSubscriptionText } = await import("./subscription.js");
      const currentTxt = await getSubscriptionText(r).catch(() => "");
      const currentItems = parseVlessLinks(currentTxt);

      const currentBuildNum = parseInt(parseBuildFromSub(currentTxt) || "104", 10);
      const nextBuildNum = isNaN(currentBuildNum) ? 105 : currentBuildNum + 1;

      // Анализ различий (Diff) с многопроходным сопоставлением серверов
      const added = [];
      const modified = [];
      const unchanged = [];
      const usedCurrentIndices = new Set();
      const matchedPairs = new Array(allUpstream.length).fill(null);

      // Проход 1: Точное совпадение по имени И эндпоинту (адрес + порт)
      allUpstream.forEach((up, upIdx) => {
        const currIdx = currentItems.findIndex(
          (c, i) => !usedCurrentIndices.has(i) && c.remark === up.formattedRemark && c.address === up.address && c.port === up.port
        );
        if (currIdx !== -1) {
          usedCurrentIndices.add(currIdx);
          matchedPairs[upIdx] = currentItems[currIdx];
        }
      });

      // Проход 2: Совпадение по имени (сервер тот же, но адрес/порт/ключи сменились)
      allUpstream.forEach((up, upIdx) => {
        if (matchedPairs[upIdx]) return;
        const currIdx = currentItems.findIndex(
          (c, i) => !usedCurrentIndices.has(i) && c.remark === up.formattedRemark
        );
        if (currIdx !== -1) {
          usedCurrentIndices.add(currIdx);
          matchedPairs[upIdx] = currentItems[currIdx];
        }
      });

      // Проход 3: Совпадение по эндпоинту (адрес + порт + протокол), если сервер был переименован
      allUpstream.forEach((up, upIdx) => {
        if (matchedPairs[upIdx]) return;
        const currIdx = currentItems.findIndex(
          (c, i) => !usedCurrentIndices.has(i) && c.address === up.address && c.port === up.port && (c.protocol || "vless") === (up.protocol || "vless")
        );
        if (currIdx !== -1) {
          usedCurrentIndices.add(currIdx);
          matchedPairs[upIdx] = currentItems[currIdx];
        }
      });

      const processedUpstream = allUpstream.map((up, upIdx) => {
        const curr = matchedPairs[upIdx];
        let status = "added";
        let changeDesc = "";

        if (curr) {
          const sameUuid = curr.uuid === up.uuid;
          const samePbk = curr.params?.pbk === up.params?.pbk;
          const sameSni = curr.params?.sni === up.params?.sni;
          const samePort = curr.port === up.port;
          const sameAddress = curr.address === up.address;
          const sameRemark = curr.remark === up.formattedRemark;

          if (sameUuid && samePbk && sameSni && samePort && sameAddress && sameRemark) {
            status = "unchanged";
            unchanged.push(up);
          } else {
            status = "modified";
            const changes = [];
            if (!sameRemark) changes.push(`Имя: ${curr.remark} → ${up.formattedRemark}`);
            if (!sameAddress) changes.push(`Адрес: ${curr.address} → ${up.address}`);
            if (!samePort) changes.push(`Порт: ${curr.port} → ${up.port}`);
            if (!sameUuid) changes.push("UUID");
            if (!samePbk) changes.push("Reality PBK");
            if (!sameSni) changes.push("SNI");
            changeDesc = `Изменено: ${changes.join(", ")}`;
            modified.push({ ...up, changeDesc });
          }
        } else {
          status = "added";
          changeDesc = "Новый сервер";
          added.push(up);
        }

        return { ...up, status, changeDesc };
      });

      const removed = currentItems
        .map((item, idx) => {
          if (usedCurrentIndices.has(idx)) return null;
          return {
            ...item,
            formattedRemark: item.remark,
            status: "removed",
            changeDesc: "Удален в источнике",
          };
        })
        .filter(Boolean);

      // Формируем готовый TXT
      const updatedUrls = processedUpstream.map((item) => {
        try {
          const u = new URL(item.url);
          u.hash = "#" + encodeURIComponent(item.formattedRemark);
          return u.toString();
        } catch {
          return item.url;
        }
      });

      const previewTxt = [
        "# profile-title: 💎 PiskoVPN 💎",
        "# profile-update-interval: 1",
        `# announce: Версия: v0.2.2-X | build-${nextBuildNum}`,
        "# support-url: https://t.me/piskoapps_bot",
        `# build-${nextBuildNum}`,
        "",
        ...updatedUrls,
      ].join("\n");

      const previewJsonItems = processedUpstream.map((p) => {
        if (p.rawJson) {
          return {
            ...p.rawJson,
            remarks: p.formattedRemark,
          };
        }
        return convertVlessToJson([{ ...p, remark: p.formattedRemark }])[0];
      });

      return res.status(200).json({
        ok: true,
        fetchTime,
        upstreamCount: allUpstream.length,
        currentCount: currentItems.length,
        currentBuild: currentBuildNum,
        nextBuild: nextBuildNum,
        diff: {
          added,
          modified,
          removed,
          unchanged,
        },
        items: [...processedUpstream, ...removed],
        previewTxt,
        previewJson: JSON.stringify(previewJsonItems, null, 2),
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // API Action: Применить изменения
  if (req.method === "POST" && action === "apply") {
    try {
      const { txt, json, build } = req.body || {};
      if (!txt || typeof txt !== "string") {
        return res.status(400).json({ error: "Пустой текст подписки" });
      }

      const r = getRedis();
      const repo = process.env.GITHUB_REPO || "FivFiv133/piskovpn-api";
      const ghToken = process.env.GITHUB_TOKEN;

      // 1. Сохраняем в Redis
      await r.set("sub_cache", txt, "EX", 86400).catch(() => {});
      if (json) {
        await r.set("sub_json_cache", json, "EX", 86400).catch(() => {});
      }

      // 2. Пушим в GitHub
      const ghTxt = await pushToGithub("PiskoVPN.txt", txt, ghToken, repo);
      let ghJson = null;
      if (json) {
        ghJson = await pushToGithub("PiskoVPN.json", json, ghToken, repo);
      }

      return res.status(200).json({
        ok: true,
        build: build || "104",
        github: { txt: ghTxt, json: ghJson },
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // HTML Dashboard
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.status(200).send(`
<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <title>PiskoVPN · Сверка конфигов</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg: #050508;
      --card: #0e1017;
      --card-inner: #131722;
      --border: #1e2235;
      --border-focus: #3b4261;
      --accent: #8b5cf6;
      --accent-glow: rgba(139,92,246,0.18);
      --cyan: #06b6d4;
      --green: #10b981;
      --green-bg: rgba(16,185,129,0.12);
      --yellow: #f59e0b;
      --yellow-bg: rgba(245,158,11,0.12);
      --red: #f43f5e;
      --red-bg: rgba(244,63,94,0.12);
      --text: #f1f5f9;
      --text-muted: #64748b;
      --text-sub: #94a3b8;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg);
      color: var(--text);
      font-family: 'Plus Jakarta Sans', sans-serif;
      min-height: 100vh;
      padding: 24px 20px 48px;
    }
    .container { max-width: 1200px; margin: 0 auto; }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 24px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
    }
    .brand { display: flex; align-items: center; gap: 12px; }
    .brand-icon {
      width: 40px;
      height: 40px;
      border-radius: 12px;
      background: linear-gradient(135deg, rgba(139,92,246,0.25), rgba(6,182,212,0.15));
      border: 1px solid rgba(139,92,246,0.35);
      display: flex;
      align-items: center;
      justify-content: center;
      color: #c4b5fd;
      box-shadow: 0 0 16px rgba(139,92,246,0.2);
    }
    .brand-title { font-size: 20px; font-weight: 800; letter-spacing: -0.5px; }
    .nav-links { display: flex; gap: 8px; align-items: center; }
    .nav-btn {
      background: var(--card);
      border: 1px solid var(--border);
      color: var(--text-sub);
      padding: 8px 14px;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 600;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: all 0.15s ease;
    }
    .nav-btn:hover { border-color: var(--accent); color: #fff; transform: translateY(-1px); }

    /* Bento Cards */
    .grid-top {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 14px;
      margin-bottom: 24px;
    }
    @media(max-width: 800px) { .grid-top { grid-template-columns: repeat(2, 1fr); } }
    .stat-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 18px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .stat-title { font-size: 11px; font-weight: 700; color: var(--text-muted); text-transform: uppercase; margin-bottom: 6px; letter-spacing: 0.05em; }
    .stat-val { font-size: 26px; font-weight: 800; font-family: 'JetBrains Mono', monospace; }
    .stat-icon {
      width: 38px;
      height: 38px;
      border-radius: 10px;
      display: flex;
      align-items: center;
      justify-content: center;
    }

    /* Action bar */
    .source-box {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 20px;
      margin-bottom: 24px;
    }
    .source-label { font-size: 13px; font-weight: 700; margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center; }
    .input-row { display: flex; gap: 10px; }
    .source-input {
      flex: 1;
      background: var(--card-inner);
      border: 1px solid var(--border);
      color: #fff;
      font-family: 'JetBrains Mono', monospace;
      font-size: 13px;
      padding: 11px 16px;
      border-radius: 10px;
      outline: none;
      transition: all 0.2s;
    }
    .source-input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(139,92,246,0.15); }
    .btn-fetch {
      background: linear-gradient(135deg, #8b5cf6, #6366f1);
      border: none;
      color: #fff;
      padding: 11px 22px;
      border-radius: 10px;
      font-weight: 700;
      font-size: 13px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      transition: all 0.2s;
    }
    .btn-fetch:hover { filter: brightness(1.15); transform: translateY(-1px); }
    .btn-fetch:disabled { opacity: 0.5; cursor: not-allowed; }

    .btn-apply {
      background: linear-gradient(135deg, #10b981, #059669);
      border: none;
      color: #fff;
      padding: 12px 24px;
      border-radius: 10px;
      font-weight: 800;
      font-size: 14px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      transition: all 0.2s;
    }
    .btn-apply:hover { filter: brightness(1.15); transform: translateY(-1px); }
    .btn-apply:disabled { opacity: 0.5; cursor: not-allowed; }

    /* Results Table */
    .table-container {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      overflow: hidden;
      margin-bottom: 24px;
    }
    .table-header {
      padding: 16px 22px;
      background: var(--card-inner);
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .table-title { font-size: 15px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; text-align: left; }
    th { padding: 14px 20px; color: var(--text-muted); font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; border-bottom: 1px solid var(--border); }
    td { padding: 14px 20px; border-bottom: 1px solid rgba(255,255,255,0.03); }
    tr:hover td { background: rgba(255,255,255,0.02); }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 9px;
      border-radius: 6px;
      font-size: 11px;
      font-weight: 700;
    }
    .badge-added { background: var(--green-bg); color: var(--green); border: 1px solid rgba(16,185,129,0.3); }
    .badge-modified { background: var(--yellow-bg); color: var(--yellow); border: 1px solid rgba(245,158,11,0.3); }
    .badge-removed { background: var(--red-bg); color: var(--red); border: 1px solid rgba(244,63,94,0.3); }
    .badge-unchanged { background: rgba(255,255,255,0.05); color: var(--text-sub); border: 1px solid var(--border); }

    .toast {
      position: fixed;
      bottom: 24px;
      right: 24px;
      background: #131722;
      color: #fff;
      padding: 14px 20px;
      border-radius: 12px;
      border: 1px solid var(--accent);
      box-shadow: 0 10px 30px rgba(0,0,0,0.5);
      display: none;
      z-index: 1000;
      font-weight: 600;
    }
    .spinner {
      border: 2px solid rgba(255,255,255,0.2);
      border-left-color: #fff;
      border-radius: 50%;
      width: 14px;
      height: 14px;
      animation: spin 0.6s linear infinite;
      display: inline-block;
    }
    @keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
  </style>
</head>
<body>

<svg style="display:none">
  <symbol id="i-diamond" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M6 3h12l4 6-10 12L2 9l4-6z"/><path d="M11 3 8 9l4 12 4-12-3-6"/><path d="M2 9h20"/>
  </symbol>
  <symbol id="i-sync" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/>
  </symbol>
  <symbol id="i-server" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <rect x="2" y="2" width="20" height="8" rx="2" ry="2"/><rect x="2" y="14" width="20" height="8" rx="2" ry="2"/><line x1="6" y1="6" x2="6.01" y2="6"/><line x1="6" y1="18" x2="6.01" y2="18"/>
  </symbol>
  <symbol id="i-plus" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
  </symbol>
  <symbol id="i-edit" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
  </symbol>
  <symbol id="i-trash" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
  </symbol>
  <symbol id="i-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <polyline points="20 6 9 17 4 12"/>
  </symbol>
  <symbol id="i-zap" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>
  </symbol>
  <symbol id="i-rocket" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>
  </symbol>
</svg>

<div class="container">
  <header>
    <div class="brand">
      <div class="brand-icon">
        <svg style="width:22px;height:22px"><use href="#i-sync"/></svg>
      </div>
      <div>
        <div class="brand-title">PiskoVPN Sync & Comparator</div>
        <div style="font-size: 12px; color: var(--text-muted);">Автоматическая сверка и обновление с апстрима</div>
      </div>
    </div>
    <div class="nav-links">
      <a href="/stats" class="nav-btn">
        <svg style="width:14px;height:14px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="9" y1="21" x2="9" y2="9"/></svg>
        Панель / Stats
      </a>
      <a href="/health" class="nav-btn">
        <svg style="width:14px;height:14px" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>
        Health HUD
      </a>
    </div>
  </header>

  <!-- Top Metrics -->
  <div class="grid-top">
    <div class="stat-card">
      <div>
        <div class="stat-title">В источнике</div>
        <div class="stat-val" id="statUpstream">-</div>
      </div>
      <div class="stat-icon" style="background: rgba(139,92,246,0.12); color: #c4b5fd;">
        <svg style="width:20px;height:20px"><use href="#i-server"/></svg>
      </div>
    </div>
    <div class="stat-card">
      <div>
        <div class="stat-title" style="color: var(--green);">Новых (Added)</div>
        <div class="stat-val" style="color: var(--green);" id="statAdded">-</div>
      </div>
      <div class="stat-icon" style="background: var(--green-bg); color: var(--green);">
        <svg style="width:20px;height:20px"><use href="#i-plus"/></svg>
      </div>
    </div>
    <div class="stat-card">
      <div>
        <div class="stat-title" style="color: var(--yellow);">Изменено (Modified)</div>
        <div class="stat-val" style="color: var(--yellow);" id="statModified">-</div>
      </div>
      <div class="stat-icon" style="background: var(--yellow-bg); color: var(--yellow);">
        <svg style="width:20px;height:20px"><use href="#i-edit"/></svg>
      </div>
    </div>
    <div class="stat-card">
      <div>
        <div class="stat-title" style="color: var(--red);">Удалено (Removed)</div>
        <div class="stat-val" style="color: var(--red);" id="statRemoved">-</div>
      </div>
      <div class="stat-icon" style="background: var(--red-bg); color: var(--red);">
        <svg style="width:20px;height:20px"><use href="#i-trash"/></svg>
      </div>
    </div>
  </div>

  <!-- Source Input Box -->
  <div class="source-box" style="display: flex; flex-direction: column; gap: 16px;">
    <div>
      <div class="source-label" style="margin-bottom: 8px;">
        <span style="font-weight: 700; color: #fff;">Основной источник:</span>
        <span style="color: var(--text-muted); font-size: 11px;">Happ Client Emulation + HWID Bypass</span>
      </div>
      <input type="text" id="upstreamUrl" class="source-input" style="width: 100%; box-sizing: border-box;" value="https://mydomik.online/s/Vn1Gepxb08" placeholder="https://sale.dripstore.biz/key">
    </div>

    <div>
      <div class="source-label" style="margin-bottom: 8px;">
        <span style="font-weight: 700; color: #a78bfa;">Резервный источник (GitHub):</span>
        <span style="color: var(--text-muted); font-size: 11px;">Резервные обходы блокировок (CYBERPORTAL)</span>
      </div>
      <input type="text" id="backupUrl" class="source-input" style="width: 100%; box-sizing: border-box;" value="https://raw.githubusercontent.com/whoahaow/rjsxrd/refs/heads/main/githubmirror/bypass/bypass-all.txt" placeholder="https://raw.githubusercontent.com/.../bypass-all.txt">
    </div>

    <div style="display: flex; justify-content: flex-end; margin-top: 4px;">
      <button class="btn-fetch" id="btnFetch" onclick="fetchAndCompare()">
        <svg style="width:16px;height:16px"><use href="#i-zap"/></svg>
        <span>Сверить источники</span>
      </button>
    </div>
  </div>

  <!-- Action apply bar -->
  <div id="applyBar" style="display: none; background: rgba(16,185,129,0.06); border: 1px solid rgba(16,185,129,0.25); border-radius: 16px; padding: 18px 24px; margin-bottom: 24px; align-items: center; justify-content: space-between;">
    <div>
      <div style="font-size: 15px; font-weight: 700; color: #fff;">Готово к применению в подписку</div>
      <div style="font-size: 12px; color: var(--text-sub);" id="applyDesc">Новый билд: 67 · Серверов: 16</div>
    </div>
    <button class="btn-apply" id="btnApply" onclick="applyChanges()">
      <svg style="width:18px;height:18px"><use href="#i-rocket"/></svg>
      <span>Применить и обновить подписку (Build + 1)</span>
    </button>
  </div>

  <!-- Servers Diff Table -->
  <div class="table-container">
    <div class="table-header">
      <div class="table-title">
        <svg style="width:16px;height:16px;color:#c4b5fd"><use href="#i-server"/></svg>
        <span>Результаты сравнения конфигураций</span>
      </div>
      <div id="tableMeta" style="font-size: 12px; color: var(--text-muted);">Нажмите «Сверить с источником» для начала</div>
    </div>
    <div style="overflow-x: auto;">
      <table>
        <thead>
          <tr>
            <th>Статус</th>
            <th>Название / Remark</th>
            <th>Адрес сервера</th>
            <th>Порт</th>
            <th>Протокол / Сеть</th>
            <th>Детали изменений</th>
          </tr>
        </thead>
        <tbody id="diffBody">
          <tr>
            <td colspan="6" style="text-align: center; color: var(--text-muted); padding: 36px;">
              Нажмите кнопку «Сверить с источником» выше, чтобы получить актуальные ноды и выявить различия
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</div>

<div id="toast" class="toast"></div>

<script>
let lastResult = null;

function showToast(msg, isError = false) {
  const t = document.getElementById("toast");
  t.innerText = msg;
  t.style.borderColor = isError ? "var(--red)" : "var(--green)";
  t.style.display = "block";
  setTimeout(() => { t.style.display = "none"; }, 4000);
}

async function fetchAndCompare() {
  const btn = document.getElementById("btnFetch");
  const url = document.getElementById("upstreamUrl").value.trim();
  const backupUrl = (document.getElementById("backupUrl") ? document.getElementById("backupUrl").value.trim() : "");
  if (!url) return showToast("Укажите Основной URL источника", true);

  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> <span>Сверяем...</span>';

  try {
    const resp = await fetch("/api/sync?action=fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ upstreamUrl: url, backupUrl: backupUrl })
    });
    const data = await resp.json();

    if (!resp.ok || data.error) {
      showToast(data.error || "Ошибка сверки", true);
      return;
    }

    lastResult = data;
    renderResults(data);
    showToast("Сверка успешно завершена (" + data.fetchTime + "мс)!");
  } catch(e) {
    showToast("Ошибка сети: " + e.message, true);
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<svg style="width:16px;height:16px"><use href="#i-zap"/></svg> <span>Сверить источники</span>';
  }
}

function renderResults(data) {
  document.getElementById("statUpstream").innerText = data.upstreamCount;
  document.getElementById("statAdded").innerText = data.diff.added.length;
  document.getElementById("statModified").innerText = data.diff.modified.length;
  document.getElementById("statRemoved").innerText = data.diff.removed.length;

  document.getElementById("tableMeta").innerText = "Найдено: " + data.items.length + " серверов (Билд " + data.currentBuild + " → " + data.nextBuild + ")";

  const applyBar = document.getElementById("applyBar");
  applyBar.style.display = "flex";
  document.getElementById("applyDesc").innerText = "Текущий билд: " + data.currentBuild + " → Будет применен: " + data.nextBuild + " · Серверов: " + data.upstreamCount;

  const tbody = document.getElementById("diffBody");
  tbody.innerHTML = data.items.map(item => {
    let badgeClass = "badge-unchanged";
    let badgeText = '<svg style="width:12px;height:12px"><use href="#i-check"/></svg> Без изменений';
    if (item.status === "added") { badgeClass = "badge-added"; badgeText = '<svg style="width:12px;height:12px"><use href="#i-plus"/></svg> Новый'; }
    else if (item.status === "modified") { badgeClass = "badge-modified"; badgeText = '<svg style="width:12px;height:12px"><use href="#i-edit"/></svg> Изменен'; }
    else if (item.status === "removed") { badgeClass = "badge-removed"; badgeText = '<svg style="width:12px;height:12px"><use href="#i-trash"/></svg> Удален'; }

    const network = item.protocol === "hysteria2" ? "HYSTERIA" : (item.params?.type || "tcp").toUpperCase();
    const security = item.protocol === "hysteria2" ? "TLS" : (item.params?.security || "none").toUpperCase();

    return '<tr>' +
      '<td><span class="badge ' + badgeClass + '">' + badgeText + '</span></td>' +
      '<td style="font-weight: 600;">' + (item.formattedRemark || item.remark) + '</td>' +
      '<td style="font-family: monospace; color: var(--cyan);">' + item.address + '</td>' +
      '<td style="font-family: monospace;">' + item.port + '</td>' +
      '<td><span style="font-size: 11px; background: rgba(255,255,255,0.06); padding: 2px 6px; border-radius: 4px;">' + (item.protocol || "vless").toUpperCase() + ' · ' + network + ' · ' + security + '</span></td>' +
      '<td style="color: var(--text-sub); font-size: 12px;">' + (item.changeDesc || "—") + '</td>' +
    '</tr>';
  }).join("");
}

async function applyChanges() {
  if (!lastResult) return;
  const btn = document.getElementById("btnApply");
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> <span>Применяем и пушим...</span>';

  try {
    const resp = await fetch("/api/sync?action=apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        txt: lastResult.previewTxt,
        json: lastResult.previewJson,
        build: lastResult.nextBuild
      })
    });
    const data = await resp.json();

    if (!resp.ok || data.error) {
      showToast(data.error || "Ошибка применения", true);
      return;
    }

    showToast("🎉 Успешно! Подписка обновлена до Build-" + data.build + " и сохранена!");
    document.getElementById("applyBar").style.display = "none";
  } catch(e) {
    showToast("Ошибка применения: " + e.message, true);
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<svg style="width:18px;height:18px"><use href="#i-rocket"/></svg> <span>Применить и обновить подписку (Build + 1)</span>';
  }
}
</script>
</body>
</html>
  `);
}
