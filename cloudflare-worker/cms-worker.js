/**
 * NGOHUB — Cloudflare Worker (Live Grants Feed, Zero-Secret CMS Publish & Form Webhook Proxy)
 * -------------------------------------------------------------------------------------------
 * All sensitive credentials MUST be stored in Cloudflare Worker Secrets:
 *   - GITHUB_TOKEN             (Secret: Fine-grained PAT with Contents R/W on repo)
 *   - ADMIN_PASSWORD           (Secret: Strong admin passphrase for dashboard & publish)
 *   - GOOGLE_SHEETS_WEBHOOK_URL (Secret: Apps Script Web App URL for form submissions)
 *   - TURNSTILE_SECRET_KEY     (Secret: Cloudflare Turnstile secret key)
 *   - GRANTS_SHEET_API_URL     (Secret: Standalone Apps Script Web App URL for grants A:N)
 *   - GRANTS_API_SECRET        (Secret: Shared secret token sent to Standalone Apps Script)
 *
 * Plaintext Environment Variables (wrangler.toml / Dashboard -> Variables):
 *   - GITHUB_OWNER             (e.g. "ngohub")
 *   - GITHUB_REPO              (e.g. "ngo-hub-cloudflare")
 *   - GITHUB_MIRROR_REPO       (optional, e.g. "ngohub-platform")
 *   - ALLOWED_ORIGIN           (e.g. "https://ngo-hub.com")
 *   - DATA_FILE_PATH           (default: "site-data.json")
 */

const ALLOWED_ORIGINS = [
  "https://ngo-hub.com",
  "https://www.ngo-hub.com",
  "https://test.ngo-hub.com",
  "https://ngohub-staging.pages.dev"
];

const CLIMATE_SECTOR_LABEL = "المنح المناخية والطاقة النظيفة (الهدفان 7 و13)";

async function verifyTurnstileToken(token, secret, remoteIp) {
  if (!secret) return true;
  if (!token) return false;
  const formData = new FormData();
  formData.append("secret", secret);
  formData.append("response", token);
  if (remoteIp) formData.append("remoteip", remoteIp);

  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body: formData
  });
  const outcome = await res.json();
  return !!outcome.success;
}

function getCorsOrigin(request, env) {
  const origin = request.headers.get("Origin") || "";
  const isLocalhost = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  if (isLocalhost) return origin;
  if (env.ALLOWED_ORIGIN && origin === env.ALLOWED_ORIGIN) return origin;
  if (ALLOWED_ORIGINS.includes(origin)) return origin;
  return env.ALLOWED_ORIGIN || "https://ngo-hub.com";
}

function jsonResponse(body, status, headers) {
  return new Response(JSON.stringify(body), { status, headers });
}

function sanitizeCopy(text) {
  if (!text) return "";
  return String(text)
    .replace(/المستفيدين|مستفيدين/g, "الفئات المستهدفة")
    .replace(/المستفيدة|مستفيدة/g, "الأسر الأولى بالرعاية")
    .replace(/المستفيد|مستفيد/g, "الفئات المستهدفة")
    .replace(/الحوكمة|حوكمة/g, "الإدارة الرشيدة والنزاهة")
    .trim();
}

function pickField(row, candidates) {
  if (!row || typeof row !== "object") return "";
  for (const key of candidates) {
    if (row[key] !== undefined && row[key] !== null && String(row[key]).trim() !== "") {
      return String(row[key]).trim();
    }
  }
  const normalizedMap = {};
  for (const [k, v] of Object.entries(row)) {
    const nk = k.replace(/[\s_]+/g, "").toLowerCase();
    normalizedMap[nk] = String(v || "").trim();
  }
  for (const key of candidates) {
    const nk = key.replace(/[\s_]+/g, "").toLowerCase();
    if (normalizedMap[nk]) return normalizedMap[nk];
  }
  return "";
}

function isValidApplyUrl(url) {
  if (!url) return false;
  const trimmed = url.trim();
  if (!/^https?:\/\/.+/i.test(trimmed)) return false;
  // Reject bare facebook.com/ root URLs
  if (/^https?:\/\/(www\.|m\.)?facebook\.com\/?(\?.*)?$/i.test(trimmed)) return false;
  return true;
}

function normalizeSector(rawSector, title, summary) {
  const combined = `${rawSector} ${title} ${summary}`.toLowerCase();
  const climateRegex = /(مناخ|بيئ|طاقة|نظيفة|شمسية|متجددة|مياه|نفايات|تدوير|زراعة|تنوع بيولوجي|خضراء|انبعاث|كربون|climate|energy|clean|green|water|solar|environment|biodiversity|sdg\s*7|sdg\s*13)/i;
  if (climateRegex.test(combined)) {
    return { sector: CLIMATE_SECTOR_LABEL, isClimate: true };
  }
  if (/(شباب|تعليم|تدريب|مهارات|وظائف|youth|education|training)/i.test(rawSector)) {
    return { sector: "تمكين الشباب والتعليم", isClimate: false };
  }
  if (/(مرأة|أسرة|طفل|حماية|مجتمع|تنمية|women|community|social)/i.test(rawSector)) {
    return { sector: "التنمية المجتمعية وتمكين المرأة", isClimate: false };
  }
  if (/(صح|طب|إعاقة|health|medical)/i.test(rawSector)) {
    return { sector: "الصحة والرعاية المجتمعية", isClimate: false };
  }
  if (/(تقني|رقم|تكنولوج|ذكاء|ابتكار|tech|digital|innovation|ai)/i.test(rawSector)) {
    return { sector: "التحول الرقمي والابتكار", isClimate: false };
  }
  return { sector: sanitizeCopy(rawSector) || "التنمية المستدامة والشراكات", isClimate: false };
}

function parseDeadlineStatus(rawDeadline) {
  if (!rawDeadline) return { deadline: "مفتوحة / غير محدد", isExpired: false };
  const clean = rawDeadline.trim();
  if (/^(مفتوح|مفتوحة|مستمر|مستمرة|متاح|rolling|open|ongoing)$/i.test(clean)) {
    return { deadline: clean, isExpired: false };
  }

  let parsedDate = null;
  const isoMatch = clean.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  const dmyMatch = clean.match(/(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (isoMatch) {
    parsedDate = new Date(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]), 23, 59, 59);
  } else if (dmyMatch) {
    parsedDate = new Date(Number(dmyMatch[3]), Number(dmyMatch[2]) - 1, Number(dmyMatch[1]), 23, 59, 59);
  } else {
    const t = Date.parse(clean);
    if (!Number.isNaN(t)) parsedDate = new Date(t);
  }

  if (!parsedDate || Number.isNaN(parsedDate.getTime())) {
    return { deadline: clean, isExpired: false };
  }

  // Compare against Cairo local day end
  const now = new Date();
  return {
    deadline: clean,
    isExpired: parsedDate.getTime() < now.getTime()
  };
}

function isAllowedSiteRequest(request, env) {
  const origin = request.headers.get("Origin") || "";
  const referer = request.headers.get("Referer") || "";
  const clientHeader = request.headers.get("X-NGOHUB-Client") || "";
  const allowedList = [...ALLOWED_ORIGINS];
  if (env.ALLOWED_ORIGIN && !allowedList.includes(env.ALLOWED_ORIGIN)) {
    allowedList.push(env.ALLOWED_ORIGIN);
  }
  const matchesAllowed = (val) => {
    if (!val) return false;
    if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(val)) return true;
    return allowedList.some((o) => val === o || val.startsWith(o + "/"));
  };
  return clientHeader === "web" && (matchesAllowed(origin) || matchesAllowed(referer));
}

function transformSheetRows(rows) {
  const grants = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const title = pickField(r, ["اسم_المنحة", "اسم المنحة", "title", "grant_name", "الاسم"]);
    const applyUrl = pickField(r, ["رابط_التقديم", "رابط التقديم", "applyUrl", "link", "url"]);
    const rawDesc = pickField(r, ["ملخص_المنحة_والشروط", "ملخص المنحة والشروط", "الوصف", "الملخص", "التفاصيل", "summary", "description"]);

    // Exclude only corrupted rows
    if (!title || !isValidApplyUrl(applyUrl)) continue;
    if (`${title} ${rawDesc}`.includes("النص المستخرج يمثل واجهة وترويسة عامة")) continue;

    const rawId = pickField(r, ["ID", "id"]);
    const rawDonor = pickField(r, ["الجهة_المانحة", "الجهة المانحة", "المانح", "donor", "organization"]);
    const rawDonorType = pickField(r, ["نوع_الجهة", "نوع الجهة", "donorType"]);
    const rawSector = pickField(r, ["القطاع_التنموي", "القطاع التنموي", "القطاع", "sector", "category"]);
    const rawRegion = pickField(r, ["النطاق_الجغرافي", "النطاق الجغرافي", "الدولة", "المنطقة", "region", "location"]) || rawDonorType;
    const rawAmount = pickField(r, ["قيمة_المنحة", "قيمة المنحة", "التمويل", "amount", "fundingAmount"]);
    const rawDeadline = pickField(r, ["آخر_موعد_للتقديم", "آخر موعد للتقديم", "تاريخ_الانتهاء", "تاريخ الانتهاء", "الموعد_النهائي", "آخر_موعد", "deadline"]);
    const rawSheetStatus = pickField(r, ["الحالة", "status"]);
    const rawEligibility = pickField(r, ["الفئة_المستهدفة", "الفئة المستهدفة", "شروط_التقديم", "المتطلبات", "eligibility"]);
    const introSessionDate = sanitizeCopy(pickField(r, ["تاريخ_اللقاء_التعريفي", "تاريخ اللقاء التعريفي", "introDate"]));
    const introSessionUrl = pickField(r, ["رابط_اللقاء_التعريفي", "رابط اللقاء التعريفي", "introUrl"]);

    const cleanTitle = sanitizeCopy(title);
    const cleanSummary = sanitizeCopy(rawDesc || rawEligibility || "فرصة تمويل وتأهيل للجمعيات الأهلية والمبادرات التنموية.");
    const cleanDonor = sanitizeCopy(rawDonor || "جهة مانحة دولية");
    const cleanRegion = sanitizeCopy(rawRegion || "مصر والشرق الأوسط");
    const cleanAmount = sanitizeCopy(rawAmount || "وفق مقترح المشروع");
    const cleanEligibility = sanitizeCopy(rawEligibility || cleanSummary);

    const { sector, isClimate } = normalizeSector(rawSector, cleanTitle, cleanSummary);
    const deadlineInfo = parseDeadlineStatus(rawDeadline);
    const isExpired = deadlineInfo.isExpired || /مغلق|منته/i.test(rawSheetStatus);

    let grantType = "ngo";
    if (/أمم متحدة|UNDP|UNOPS|UNIDO|FAO|UNICEF|UNEP|UN Women|UN\b/i.test(`${cleanDonor} ${rawDonorType} ${cleanTitle}`)) {
      grantType = "un_agencies";
    } else if (/شباب|فرد|أفراد|زمالة|تدريب|منحة دراسية/i.test(`${rawDonorType} ${cleanTitle}`)) {
      grantType = "individual_green";
    } else if (/ابتكار|تحدي|مشروع|مناقص/i.test(cleanTitle)) {
      grantType = "project";
    }

    grants.push({
      id: rawId || `sheet-${r._rowNumber || (i + 2)}`,
      title: cleanTitle,
      donor: cleanDonor,
      donorType: sanitizeCopy(rawDonorType),
      type: grantType,
      summary: cleanSummary,
      eligibility: cleanEligibility,
      applyUrl,
      sector,
      category: sector,
      isClimate,
      region: cleanRegion,
      location: cleanRegion,
      amount: cleanAmount,
      fundingAmount: cleanAmount,
      deadline: deadlineInfo.deadline,
      isExpired,
      statusLabel: isExpired ? "مغلقة / منتهي الموعد" : "مفتوحة للتقديم",
      introSessionDate,
      introSessionUrl: /^https?:\/\/.+/i.test(introSessionUrl) ? introSessionUrl : ""
    });
  }

  // Active first, expired at bottom
  grants.sort((a, b) => Number(a.isExpired) - Number(b.isExpired));

  const stats = {
    total: grants.length,
    active: grants.filter((g) => !g.isExpired).length,
    expired: grants.filter((g) => g.isExpired).length,
    climate: grants.filter((g) => g.isClimate).length
  };

  return { grants, stats };
}

async function handleGetGrants(request, env, ctx, headers) {
  // Block direct browser navigation or external scrapers: only NGOHUB site may call this endpoint
  if (request.headers.get("Sec-Fetch-Mode") === "navigate") {
    return Response.redirect("https://ngo-hub.com/grants.html", 302);
  }
  if (!isAllowedSiteRequest(request, env)) {
    return jsonResponse({ ok: false, error: "الوصول مقتصر على منصة NGOHUB فقط" }, 403, headers);
  }

  if (!env.GRANTS_SHEET_API_URL || !env.GRANTS_API_SECRET) {
    return jsonResponse({
      ok: false,
      error: "لم يتم ضبط GRANTS_SHEET_API_URL أو GRANTS_API_SECRET في أسرار النظام",
      stats: { total: 0, active: 0, expired: 0, climate: 0 },
      grants: []
    }, 503, headers);
  }

  const url = new URL(request.url);
  const bypassCache = url.searchParams.get("refresh") === "1";
  const cache = caches.default;
  const cacheKey = new Request(`https://api.ngo-hub.com/grants?v=2`, { method: "GET" });

  if (!bypassCache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const clonedHeaders = new Headers(cached.headers);
      clonedHeaders.set("Access-Control-Allow-Origin", headers["Access-Control-Allow-Origin"]);
      clonedHeaders.set("X-Cache", "HIT");
      return new Response(cached.body, { status: cached.status, headers: clonedHeaders });
    }
  }

  const sep = env.GRANTS_SHEET_API_URL.includes("?") ? "&" : "?";
  const upstreamUrl = `${env.GRANTS_SHEET_API_URL}${sep}token=${encodeURIComponent(env.GRANTS_API_SECRET)}`;

  const upstreamRes = await fetch(upstreamUrl, {
    method: "GET",
    headers: { "Accept": "application/json" }
  });

  if (!upstreamRes.ok) {
    return jsonResponse({
      ok: false,
      error: "تعذر جلب البيانات من مصدر المنح",
      stats: { total: 0, active: 0, expired: 0, climate: 0 },
      grants: []
    }, 502, headers);
  }

  const rawJson = await upstreamRes.json();
  if (!rawJson || !rawJson.ok || !Array.isArray(rawJson.rows)) {
    return jsonResponse({
      ok: false,
      error: (rawJson && rawJson.error) || "استجابة غير صالحة من مصدر المنح",
      stats: { total: 0, active: 0, expired: 0, climate: 0 },
      grants: []
    }, 502, headers);
  }

  const { grants, stats } = transformSheetRows(rawJson.rows);
  const payload = {
    ok: true,
    updatedAt: rawJson.updatedAt || new Date().toISOString(),
    stats,
    grants
  };

  const response = new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      ...headers,
      "Cache-Control": "public, max-age=300",
      "X-Cache": "MISS"
    }
  });

  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
  }

  return response;
}

async function commitFileToGitHub(repoOwner, repoName, filePath, contentObj, commitMessage, token) {
  const ghUrl = `https://api.github.com/repos/${repoOwner}/${repoName}/contents/${filePath}`;
  const ghHeaders = {
    "Authorization": `Bearer ${token}`,
    "Accept": "application/vnd.github+json",
    "User-Agent": "NGOHUB-Static-CMS-Worker"
  };

  let sha;
  const getRes = await fetch(ghUrl, { headers: ghHeaders });
  if (getRes.ok) {
    const existing = await getRes.json();
    sha = existing.sha;
  }

  const bytes = new TextEncoder().encode(JSON.stringify(contentObj, null, 2));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);

  return fetch(ghUrl, {
    method: "PUT",
    headers: { ...ghHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: commitMessage || "CMS update from NGOHUB Admin Dashboard",
      content: btoa(bin),
      ...(sha ? { sha } : {})
    })
  });
}

export default {
  async fetch(request, env, ctx) {
    const corsOrigin = getCorsOrigin(request, env);
    const headers = {
      "Access-Control-Allow-Origin": corsOrigin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-NGOHUB-Client",
      "Content-Type": "application/json; charset=utf-8"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }

    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/grants" || url.searchParams.get("action") === "grants")) {
      return handleGetGrants(request, env, ctx, headers);
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405, headers);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "صيغة JSON غير صالحة" }, 400, headers);
    }

    // 1. Public Form Submission Proxy (Turnstile-protected & hides GOOGLE_SHEETS_WEBHOOK_URL)
    if (body.action === "submit") {
      if (env.TURNSTILE_SECRET_KEY) {
        const ip = request.headers.get("CF-Connecting-IP") || "";
        const validHuman = await verifyTurnstileToken(body.turnstileToken, env.TURNSTILE_SECRET_KEY, ip);
        if (!validHuman) {
          return jsonResponse({ error: "فشل التحقق الأمني (Turnstile). يرجى المحاولة مرة أخرى." }, 403, headers);
        }
      }
      if (!env.GOOGLE_SHEETS_WEBHOOK_URL) {
        return jsonResponse({ error: "لم يتم ضبط GOOGLE_SHEETS_WEBHOOK_URL في أسرار العامل السحابي" }, 503, headers);
      }
      const payload = body.payload && typeof body.payload === "object" ? body.payload : {};
      try {
        await fetch(env.GOOGLE_SHEETS_WEBHOOK_URL, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify(payload)
        });
        return jsonResponse({ ok: true, forwarded: true }, 200, headers);
      } catch (err) {
        return jsonResponse({ error: "تعذر الاتصال بمحرك الجداول السحابي", details: String(err) }, 502, headers);
      }
    }

    // 2. Admin-Only Actions: Require ADMIN_PASSWORD in Authorization Bearer header
    const auth = request.headers.get("Authorization") || "";
    if (!env.ADMIN_PASSWORD || auth !== `Bearer ${env.ADMIN_PASSWORD}`) {
      return jsonResponse({ error: "بيانات الدخول غير صحيحة أو الجلسة غير مصرح لها" }, 401, headers);
    }

    if (body.action === "verify") {
      return jsonResponse({ ok: true, role: "admin" }, 200, headers);
    }

    if (body.action === "publish") {
      if (!body.data || typeof body.data !== "object") {
        return jsonResponse({ error: "بيانات النشر مفقودة أو غير صالحة" }, 400, headers);
      }
      if (!env.GITHUB_TOKEN) {
        return jsonResponse({ error: "لم يتم ضبط GITHUB_TOKEN في أسرار العامل السحابي" }, 503, headers);
      }

      const allowedFiles = ["site-data.json"];
      const requestedPath = body.path || env.DATA_FILE_PATH || "site-data.json";
      const filePath = allowedFiles.includes(requestedPath) ? requestedPath : "site-data.json";

      const owner = env.GITHUB_OWNER || "ngohub";
      const primaryRepo = env.GITHUB_REPO || "ngo-hub-cloudflare";

      const primaryRes = await commitFileToGitHub(
        owner,
        primaryRepo,
        filePath,
        body.data,
        body.message || `cms: publish ${filePath} from admin dashboard`,
        env.GITHUB_TOKEN
      );

      if (!primaryRes.ok) {
        const errText = await primaryRes.text();
        return jsonResponse({ error: "فشل النشر على GitHub", details: errText }, 502, headers);
      }

      if (env.GITHUB_MIRROR_REPO) {
        await commitFileToGitHub(
          owner,
          env.GITHUB_MIRROR_REPO,
          filePath,
          body.data,
          body.message || `cms: sync ${filePath} from admin dashboard`,
          env.GITHUB_TOKEN
        ).catch(() => {});
      }

      return jsonResponse({
        ok: true,
        file: filePath,
        publishedAt: new Date().toISOString()
      }, 200, headers);
    }

    return jsonResponse({ error: "طلب غير مدعوم" }, 400, headers);
  }
};
