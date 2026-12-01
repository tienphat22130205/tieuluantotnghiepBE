const axios = require('axios');
const FormData = require('form-data');
const { HTTP_STATUS } = require('../../constants');

const ALLOWED_LANGUAGES = ['vi', 'en'];
const ALLOWED_TONES = ['fun', 'chill', 'professional'];
const ALLOWED_LENGTHS = ['short', 'medium', 'long'];
const RETRYABLE_STATUS_CODES = new Set([429, 502, 503, 504]);
const RETRYABLE_ERROR_CODES = new Set(['ECONNABORTED', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN']);

let activeWakeUpPromise = null;
let lastWakeUpSuccessAt = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class AIService {
  static resolveAiBaseUrl({ allowLocalFallback = true } = {}) {
    const raw = String(process.env.AI_API_BASE_URL || process.env.AI_SERVICE_URL || '').trim();
    if (raw) {
      return raw.replace(/\/+$/, '');
    }
    return allowLocalFallback ? 'http://localhost:8000' : '';
  }

  static async wakeUpAIService(aiBaseUrl, { force = false, minIntervalMs = 15000 } = {}) {
    if (!aiBaseUrl) return false;
    if (!force && Date.now() - lastWakeUpSuccessAt < minIntervalMs) {
      return true;
    }
    if (activeWakeUpPromise) {
      return activeWakeUpPromise;
    }

    activeWakeUpPromise = axios
      .get(`${aiBaseUrl}/health`, {
        timeout: Number(process.env.AI_WAKEUP_TIMEOUT_MS || 25000),
      })
      .then(() => {
        lastWakeUpSuccessAt = Date.now();
        return true;
      })
      .catch(() => false)
      .finally(() => {
        activeWakeUpPromise = null;
      });

    return activeWakeUpPromise;
  }

  static warmUpAIService({ minIntervalMs = 5 * 60 * 1000 } = {}) {
    const aiBaseUrl = this.resolveAiBaseUrl({ allowLocalFallback: false });
    if (!aiBaseUrl) return Promise.resolve(false);
    return this.wakeUpAIService(aiBaseUrl, { minIntervalMs });
  }

  static isRetryableError(error) {
    const status = error?.response?.status;
    if (RETRYABLE_STATUS_CODES.has(status)) return true;
    if (!error?.response) return true;
    return RETRYABLE_ERROR_CODES.has(error?.code);
  }

  static getRetryDelayMs(error, attempt, baseDelayMs) {
    const retryAfterHeader = error?.response?.headers?.['retry-after'];
    const retryAfterSec = Number(retryAfterHeader);
    if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
      return Math.min(Math.max(retryAfterSec * 1000, baseDelayMs), 5000);
    }
    return Math.min(baseDelayMs * (attempt + 1), 5000);
  }

  static async postWithWakeupRetry(aiBaseUrl, buildRequestFn, { maxRetries = 2, baseDelayMs = 1200 } = {}) {
    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        return await buildRequestFn();
      } catch (error) {
        lastError = error;
        if (attempt >= maxRetries || !this.isRetryableError(error)) {
          throw error;
        }

        const delayMs = this.getRetryDelayMs(error, attempt, baseDelayMs);
        const reason = error?.response?.status || error?.code || error?.message;
        console.warn(`[AI Service] Attempt ${attempt + 1} failed (${reason}); waking AI service and retrying in ${delayMs}ms...`);
        await Promise.all([
          sleep(delayMs),
          this.wakeUpAIService(aiBaseUrl, { force: true }),
        ]);
      }
    }
    throw lastError;
  }

  static mapAiErrorStatus(code, fallbackStatus = HTTP_STATUS.BAD_GATEWAY) {
    switch (String(code || '').toUpperCase()) {
      case 'NO_IMAGES':
      case 'TOO_MANY_IMAGES':
      case 'INVALID_LANGUAGE':
      case 'INVALID_TONE':
      case 'INVALID_LENGTH':
      case 'INVALID_NUM_CAPTIONS':
      case 'INVALID_IMAGE_URL':
      case 'INVALID_IMAGE_TYPE':
      case 'INVALID_IMAGE_FORMAT':
      case 'IMAGE_TOO_LARGE':
        return HTTP_STATUS.BAD_REQUEST;
      case 'CONTENT_MODERATION':
        return 422;
      case 'RATE_LIMITED':
        return 429;
      case 'TIMEOUT':
        return 504;
      case 'AI_PARSE_ERROR':
      case 'AI_SERVICE_ERROR':
        return HTTP_STATUS.BAD_GATEWAY;
      default:
        return fallbackStatus;
    }
  }

  static async callGeminiDirectJson(parts, { temperature = 0.7, maxOutputTokens = 2048, timeoutMs = 30000 } = {}) {
    const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) return null;

    const models = [...new Set([
      String(process.env.GEMINI_MODEL || '').trim(),
      'gemini-3.7-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash-lite',
      'gemini-flash-lite-latest',
      'gemini-2.5-flash',
    ].filter(Boolean))];

    for (const model of models) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
        const response = await axios.post(
          url,
          {
            contents: [{ parts }],
            generationConfig: {
              responseMimeType: 'application/json',
              temperature,
              maxOutputTokens,
            },
          },
          {
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
            },
            timeout: timeoutMs,
          }
        );

        const rawText = response.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        if (!rawText) continue;
        const cleaned = rawText
          .trim()
          .replace(/^```json\s*/i, '')
          .replace(/^```\s*/i, '')
          .replace(/\s*```$/i, '')
          .trim();
        return JSON.parse(cleaned);
      } catch (err) {
        console.warn(`[AI Direct Gemini] Model ${model} failed:`, err.response?.data?.error?.message || err.message);
      }
    }
    return null;
  }

  static async generateContentDirectWithGemini(files = [], params = {}) {
    if (!String(process.env.GEMINI_API_KEY || '').trim() || !Array.isArray(files) || files.length === 0) {
      return null;
    }

    const langLine = params.language === 'en' ? 'Write in natural, casual English.' : 'Viết bằng tiếng Việt tự nhiên, gần gũi.';
    const hashtagLine = params.includeHashtags
      ? 'Tạo 5-8 hashtag liên quan bắt đầu bằng #.'
      : 'Trả về mảng hashtags rỗng [].';
    const prompt = [
      `Bạn là AI tạo nội dung mạng xã hội. Phân tích ${files.length} ảnh đính kèm và trả về JSON thuần đúng cấu trúc:`,
      `{"captions": ["..."], "hashtags": ["#..."], "altText": ""}`,
      `Yêu cầu: ${langLine} Giọng văn: ${params.tone}. Độ dài: ${params.length}. Số lượng caption: chính xác ${params.numCaptions}. ${hashtagLine}`,
    ].join('\n');

    const parts = [
      { text: prompt },
      ...files
        .filter((f) => f && f.buffer)
        .map((f) => ({
          inlineData: {
            mimeType: f.mimetype || 'image/jpeg',
            data: f.buffer.toString('base64'),
          },
        })),
    ];

    const parsed = await this.callGeminiDirectJson(parts, { temperature: 0.8, maxOutputTokens: 2048, timeoutMs: 35000 });
    if (!parsed || !Array.isArray(parsed.captions) || parsed.captions.length === 0) {
      return null;
    }

    return {
      success: true,
      data: {
        captions: parsed.captions.slice(0, params.numCaptions || 3),
        hashtags: params.includeHashtags && Array.isArray(parsed.hashtags) ? parsed.hashtags : [],
        altText: typeof parsed.altText === 'string' ? parsed.altText : '',
        note: 'Nội dung được tạo bởi AI dựa trên phân tích hình ảnh',
        imageAnalysis: files.length > 1 ? { isCoherent: true, themeDescription: 'Nội dung được phân tích từ nhiều ảnh' } : null,
      },
      error: null,
    };
  }
  static normalizeIp(ip = '') {
    const value = String(ip || '').trim();
    if (!value) {
      return '';
    }

    if (value.startsWith('::ffff:')) {
      return value.replace('::ffff:', '');
    }

    return value;
  }

  static isPrivateOrLocalIp(ip = '') {
    if (!ip) {
      return true;
    }

    const normalized = this.normalizeIp(ip).toLowerCase();
    if (normalized === '::1' || normalized === 'localhost') {
      return true;
    }

    if (normalized.startsWith('10.') || normalized.startsWith('192.168.') || normalized.startsWith('127.')) {
      return true;
    }

    const match = normalized.match(/^(\d+)\.(\d+)\./);
    if (!match) {
      return false;
    }

    const first = Number(match[1]);
    const second = Number(match[2]);
    return first === 172 && second >= 16 && second <= 31;
  }

  static getClientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) {
      const first = String(forwarded).split(',')[0];
      const ip = this.normalizeIp(first);
      if (ip) {
        return ip;
      }
    }

    const realIp = this.normalizeIp(req.headers['x-real-ip']);
    if (realIp) {
      return realIp;
    }

    const socketIp = this.normalizeIp(req.socket?.remoteAddress || '');
    return socketIp || '';
  }

  static async detectLocationByIp(req) {
    try {
      const clientIp = this.getClientIp(req);
      const geoApiBase = String(process.env.GEO_IP_API_URL || 'https://ipwho.is').trim();

      if (!geoApiBase) {
        return {
          success: false,
          statusCode: HTTP_STATUS.SERVICE_UNAVAILABLE,
          message: 'Thiếu cấu hình GEO_IP_API_URL trong .env',
        };
      }

      const requestUrl = this.isPrivateOrLocalIp(clientIp)
        ? geoApiBase
        : `${geoApiBase.replace(/\/$/, '')}/${encodeURIComponent(clientIp)}`;

      const response = await axios.get(requestUrl, {
        timeout: Number(process.env.GEO_IP_TIMEOUT_MS || 6000),
      });

      const geo = response.data || {};
      if (geo.success === false) {
        return {
          success: false,
          statusCode: HTTP_STATUS.SERVICE_UNAVAILABLE,
          message: 'Không thể xác định vị trí tự động',
          error: geo.message || 'Geo IP service failed',
        };
      }

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: 'Xác định vị trí tự động thành công',
        data: {
          source: 'ip',
          ip: geo.ip || clientIp || null,
          location: {
            lat: typeof geo.latitude === 'number' ? geo.latitude : null,
            lng: typeof geo.longitude === 'number' ? geo.longitude : null,
            city: geo.city || '',
            region: geo.region || '',
            country: geo.country || '',
            countryCode: geo.country_code || '',
            timezone: geo.timezone?.id || '',
          },
          isApproximate: true,
        },
      };
    } catch (error) {
      return {
        success: false,
        statusCode: HTTP_STATUS.SERVICE_UNAVAILABLE,
        message: 'Không thể xác định vị trí tự động',
        error: error.response?.data?.message || error.message,
      };
    }
  }

  static normalizeParams(payload = {}) {
    const language = String(payload.language || 'vi').toLowerCase();
    const tone = String(payload.tone || 'chill').toLowerCase();
    const length = String(payload.length || 'medium').toLowerCase();
    const includeHashtags = String(payload.includeHashtags ?? 'true').toLowerCase() === 'true';

    let numCaptions = Number(payload.numCaptions || 1);
    if (!Number.isFinite(numCaptions)) {
      numCaptions = 1;
    }

    return {
      language,
      tone,
      length,
      includeHashtags,
      numCaptions,
    };
  }

  static validateParams(params) {
    if (!ALLOWED_LANGUAGES.includes(params.language)) {
      return 'language không hợp lệ. Chỉ chấp nhận: vi, en';
    }

    if (!ALLOWED_TONES.includes(params.tone)) {
      return 'tone không hợp lệ. Chỉ chấp nhận: fun, chill, professional';
    }

    if (!ALLOWED_LENGTHS.includes(params.length)) {
      return 'length không hợp lệ. Chỉ chấp nhận: short, medium, long';
    }

    if (params.numCaptions < 1 || params.numCaptions > 3) {
      return 'numCaptions phải trong khoảng 1..3';
    }

    return null;
  }

  static async generateContentFromUploadedImages(files = [], payload = {}) {
    try {
      if (!Array.isArray(files) || files.length === 0) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Vui lòng upload ít nhất 1 ảnh với key images',
        };
      }

      const params = this.normalizeParams(payload);
      const paramsError = this.validateParams(params);
      if (paramsError) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: paramsError,
        };
      }

      const aiBaseUrl = this.resolveAiBaseUrl({ allowLocalFallback: false });
      if (!aiBaseUrl) {
        const directFallback = await this.generateContentDirectWithGemini(files, params);
        if (directFallback) {
          return {
            success: true,
            statusCode: HTTP_STATUS.OK,
            message: 'Sinh nội dung AI thành công',
            data: directFallback,
          };
        }
        return {
          success: false,
          statusCode: HTTP_STATUS.SERVICE_UNAVAILABLE,
          message: 'Thiếu cấu hình AI_API_BASE_URL trong .env',
        };
      }

      const aiPath = String(process.env.AI_GENERATE_UPLOAD_PATH || '/api/generate-content-upload').trim();
      const aiUrl = `${aiBaseUrl}${aiPath.startsWith('/') ? aiPath : `/${aiPath}`}`;
      const timeoutMs = Number(process.env.AI_API_TIMEOUT_MS || 90000);

      const buildMultipartRequest = () => {
        const formData = new FormData();
        files.forEach((file, index) => {
          formData.append('images', file.buffer, {
            filename: file.originalname || `image-${index + 1}.jpg`,
            contentType: file.mimetype || 'application/octet-stream',
          });
        });

        formData.append('language', params.language);
        formData.append('tone', params.tone);
        formData.append('length', params.length);
        formData.append('includeHashtags', String(params.includeHashtags));
        formData.append('numCaptions', String(params.numCaptions));

        const headers = {
          ...formData.getHeaders(),
        };

        if (process.env.AI_API_KEY) {
          headers.Authorization = `Bearer ${process.env.AI_API_KEY}`;
        }

        return axios.post(aiUrl, formData, {
          headers,
          timeout: timeoutMs,
          maxBodyLength: Infinity,
        });
      };

      const response = await this.postWithWakeupRetry(aiBaseUrl, buildMultipartRequest, {
        maxRetries: 2,
        baseDelayMs: 1200,
      });

      if (response.data?.success === false) {
        const errorDetail = response.data?.error || {};
        const directFallback = await this.generateContentDirectWithGemini(files, params);
        if (directFallback) {
          return {
            success: true,
            statusCode: HTTP_STATUS.OK,
            message: 'Sinh nội dung AI thành công',
            data: directFallback,
          };
        }
        return {
          success: false,
          statusCode: this.mapAiErrorStatus(errorDetail.code, HTTP_STATUS.BAD_GATEWAY),
          message: errorDetail.message || 'AI service lỗi hoặc không phản hồi',
          error: errorDetail.message || errorDetail.code || 'AI_SERVICE_ERROR',
        };
      }

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: 'Sinh nội dung AI thành công',
        data: response.data,
      };
    } catch (error) {
      const directFallback = await this.generateContentDirectWithGemini(files, this.normalizeParams(payload));
      if (directFallback) {
        return {
          success: true,
          statusCode: HTTP_STATUS.OK,
          message: 'Sinh nội dung AI thành công',
          data: directFallback,
        };
      }

      const errorDetail = error.response?.data?.error;
      const status = error.response?.status
        || (errorDetail?.code ? this.mapAiErrorStatus(errorDetail.code, HTTP_STATUS.SERVICE_UNAVAILABLE) : HTTP_STATUS.SERVICE_UNAVAILABLE);
      const upstreamMessage =
        error.response?.data?.message
        || (typeof errorDetail === 'object' ? errorDetail?.message : errorDetail)
        || error.message;
      return {
        success: false,
        statusCode: status,
        message: 'AI service lỗi hoặc không phản hồi',
        error: upstreamMessage,
      };
    }
  }

  static async moderateContent({ text = '', files = [] } = {}) {
    try {
      const aiBaseUrl = this.resolveAiBaseUrl({ allowLocalFallback: true });
      const aiPath = String(process.env.AI_MODERATE_PATH || '/api/moderate-content').trim();
      const aiUrl = `${aiBaseUrl}${aiPath.startsWith('/') ? aiPath : `/${aiPath}`}`;
      const timeoutMs = Number(process.env.AI_MODERATE_TIMEOUT_MS || 25000);

      const buildModerateRequest = () => {
        const formData = new FormData();
        formData.append('text', String(text || ''));

        if (Array.isArray(files) && files.length > 0) {
          files.forEach((file, index) => {
            if (file && file.buffer) {
              formData.append('images', file.buffer, {
                filename: file.originalname || `image-${index + 1}.jpg`,
                contentType: file.mimetype || 'application/octet-stream',
              });
            }
          });
        }

        const headers = {
          ...formData.getHeaders(),
        };

        if (process.env.AI_API_KEY) {
          headers.Authorization = `Bearer ${process.env.AI_API_KEY}`;
        }

        return axios.post(aiUrl, formData, {
          headers,
          timeout: timeoutMs,
          maxBodyLength: Infinity,
        });
      };

      const response = await this.postWithWakeupRetry(aiBaseUrl, buildModerateRequest, {
        maxRetries: 1,
        baseDelayMs: 800,
      });

      const resData = response.data?.data || response.data || {};
      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        decision: resData.decision || 'APPROVED',
        isAppropriate: resData.isAppropriate ?? true,
        safetyScore: resData.safetyScore ?? 1.0,
        violationCategories: resData.violationCategories || [],
        toxicKeywordsFound: resData.toxicKeywordsFound || [],
        reasons: resData.reasons || [],
        suggestedAction: resData.suggestedAction || 'ALLOW',
        userFriendlyMessage: resData.userFriendlyMessage || '',
        data: resData,
      };
    } catch (error) {
      console.warn('AI Content Moderation call failed or timed out:', error.message);
      // Soft-fail: if AI service is unreachable, allow content to prevent blocking user actions
      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        decision: 'APPROVED',
        isAppropriate: true,
        safetyScore: 1.0,
        violationCategories: [],
        toxicKeywordsFound: [],
        reasons: [],
        suggestedAction: 'ALLOW',
        userFriendlyMessage: '',
      };
    }
  }

  static async performSearchAI(query = '', posts = [], lang = 'vi') {
    const trimmedQuery = String(query || '').trim();
    const candidatePosts = (posts || []).slice(0, 12).map((p) => ({
      id: String(p._id || p.id || ''),
      content: String(p.content || '').slice(0, 300),
      author_name: p.author ? `${p.author.firstName || ''} ${p.author.lastName || ''}`.trim() || p.author.username || '' : '',
      hashtags: Array.isArray(p.hashtags) ? p.hashtags : [],
      images: Array.isArray(p.images) ? p.images.filter(Boolean).slice(0, 1) : [],
      created_at: p.createdAt ? String(p.createdAt) : '',
    }));

    try {
      const aiBaseUrl = this.resolveAiBaseUrl({ allowLocalFallback: true });
      const aiUrl = `${aiBaseUrl}/api/search/ai`;
      const timeoutMs = Number(process.env.AI_SEARCH_TIMEOUT_MS || 55000);

      console.log(`[AI Search] Calling AI Service at ${aiUrl} for query: "${trimmedQuery}" with ${candidatePosts.length} candidate posts...`);

      const payload = {
        query: trimmedQuery,
        posts: candidatePosts,
        lang: lang === 'en' ? 'en' : 'vi',
      };

      const headers = { 'Content-Type': 'application/json' };
      if (process.env.AI_API_KEY) {
        headers.Authorization = `Bearer ${process.env.AI_API_KEY}`;
      }

      const response = await this.postWithWakeupRetry(
        aiBaseUrl,
        () => axios.post(aiUrl, payload, { headers, timeout: timeoutMs }),
        { maxRetries: 1, baseDelayMs: 1000 }
      );

      const resData = response.data?.data || response.data || {};
      return {
        success: true,
        overview: resData.overview || '',
        key_insights: resData.key_insights || [],
        suggested_keywords: resData.suggested_keywords || [],
        ranked_post_ids: resData.ranked_post_ids || [],
      };
    } catch (error) {
      console.warn('AI Search analysis call failed or timed out:', error.message);

      if (String(process.env.GEMINI_API_KEY || '').trim()) {
        const promptText = [
          `Phân tích tìm kiếm cho từ khóa "${trimmedQuery}" (${lang === 'en' ? 'English' : 'tiếng Việt'}) dựa trên các bài viết sau và trả về JSON:`,
          `{"overview": "...", "key_insights": ["..."], "ranked_post_ids": ["..."], "suggested_keywords": ["..."]}`,
          JSON.stringify(candidatePosts.map(({ id, content, author_name, hashtags }) => ({ id, content, author_name, hashtags }))),
        ].join('\n');
        const directParsed = await this.callGeminiDirectJson([{ text: promptText }], {
          temperature: 0.2,
          maxOutputTokens: 1536,
          timeoutMs: 20000,
        });
        if (directParsed && directParsed.overview) {
          return {
            success: true,
            overview: directParsed.overview || '',
            key_insights: Array.isArray(directParsed.key_insights) ? directParsed.key_insights : [],
            suggested_keywords: Array.isArray(directParsed.suggested_keywords) ? directParsed.suggested_keywords : [],
            ranked_post_ids: Array.isArray(directParsed.ranked_post_ids) ? directParsed.ranked_post_ids : [],
          };
        }
      }

      return {
        success: false,
        overview: '',
        key_insights: [],
        suggested_keywords: [],
        ranked_post_ids: [],
      };
    }
  }
}

module.exports = AIService;
