const AIService = require('./ai.service');
const { sendSuccess, sendError } = require('../../utils/response');

class AIController {
  static warmUp(req, res) {
    AIService.warmUpAIService().catch(() => {});
    return sendSuccess(res, 200, 'AI warmup triggered', { triggered: true });
  }

  static async detectLocation(req, res) {
    try {
      const result = await AIService.detectLocationByIp(req);

      if (!result.success) {
        return sendError(res, result.statusCode, result.message, result.error);
      }

      return sendSuccess(res, result.statusCode, result.message, result.data);
    } catch (error) {
      return sendError(res, 500, 'Lỗi máy chủ nội bộ', error.message);
    }
  }

  static async generatePostContentUpload(req, res) {
    try {
      const result = await AIService.generateContentFromUploadedImages(req.files || [], req.body || {});

      if (!result.success) {
        return sendError(res, result.statusCode, result.message, result.error);
      }

      return sendSuccess(res, result.statusCode, result.message, result.data);
    } catch (error) {
      return sendError(res, 500, 'Lỗi máy chủ nội bộ', error.message);
    }
  }

  static async moderateContent(req, res) {
    try {
      const result = await AIService.moderateContent({
        text: req.body?.text || '',
        files: req.files || [],
      });

      if (!result.success) {
        return sendError(res, result.statusCode, result.message, result.error);
      }

      return sendSuccess(res, result.statusCode, 'Kiểm duyệt nội dung hoàn tất', result.data);
    } catch (error) {
      return sendError(res, 500, 'Lỗi máy chủ nội bộ', error.message);
    }
  }
}

module.exports = AIController;
