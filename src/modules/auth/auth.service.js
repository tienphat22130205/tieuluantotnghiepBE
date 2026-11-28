const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('./auth.model');
const firebaseAdmin = require('../../config/firebase');
const UnbanRequest = require('./auth-unban-request.model');
const { generateToken } = require('../../utils/jwt');
const {
  validateEmail,
  validatePhone,
  validatePassword,
  validateUsername,
  validateDateOfBirth,
  isAtLeastAge,
} = require('../../utils/validation');
const { MESSAGES, HTTP_STATUS, ROLES } = require('../../constants');
const emailService = require('../../services/email.service');
const { emitToAdmin, emitAdminNotification, emitStatsUpdate } = require('../../realtime/socket');

class AuthService {
  static async releaseExpiredBanIfNeeded(user, now = new Date()) {
    if (!user || !user.isBanned || !user.banUntil) {
      return false;
    }

    if (user.banUntil > now) {
      return false;
    }

    user.isBanned = false;
    user.isActive = true;
    user.banUntil = null;
    user.unbannedAt = now;
    user.unbannedBy = null;
    await user.save();
    return true;
  }

  // Register new user
  static async register(userData) {
    try {
      const {
        email,
        phone,
        dateOfBirth,
        password,
        confirmPassword,
        firstName,
        lastName,
        location,
        clientOrigin,
      } = userData;

      // Validation
      if (!email || !phone || !dateOfBirth || !password || !confirmPassword || !firstName || !lastName) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: MESSAGES.MISSING_FIELDS,
        };
      }

      // Validate email format
      if (!validateEmail(email)) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: MESSAGES.INVALID_EMAIL,
        };
      }

      // Validate phone format
      if (!validatePhone(phone)) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: MESSAGES.INVALID_PHONE,
        };
      }

      // Validate date of birth
      if (!validateDateOfBirth(dateOfBirth)) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: MESSAGES.INVALID_DATE_OF_BIRTH,
        };
      }

      // Age gate (must be at least 13 years old)
      if (!isAtLeastAge(dateOfBirth, 13)) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: MESSAGES.MINIMUM_AGE_REQUIRED,
        };
      }

      // Validate password
      if (!validatePassword(password)) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: MESSAGES.WEAK_PASSWORD,
        };
      }

      // Check password match
      if (password !== confirmPassword) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Mật khẩu không khớp',
        };
      }

      // Check if email already exists
      let existingUser = await User.findOne({ email: email.toLowerCase() });
      if (existingUser) {
        return {
          success: false,
          statusCode: HTTP_STATUS.CONFLICT,
          message: MESSAGES.EMAIL_ALREADY_EXISTS,
        };
      }

      // Check if phone already exists
      existingUser = await User.findOne({ phone });
      if (existingUser) {
        return {
          success: false,
          statusCode: HTTP_STATUS.CONFLICT,
          message: MESSAGES.PHONE_ALREADY_EXISTS,
        };
      }

      const normalizedLocation = location && typeof location === 'object'
        ? {
            lat: typeof location.lat === 'number' ? location.lat : null,
            lng: typeof location.lng === 'number' ? location.lng : null,
            address: location.address || '',
            city: location.city || '',
            country: location.country || '',
            updatedAt: new Date(),
          }
        : undefined;

      // Create new user
      const newUser = new User({
        username: null, // Username will be set later
        email: email.toLowerCase(),
        phone,
        dateOfBirth: new Date(dateOfBirth),
        password,
        firstName: firstName || '',
        lastName: lastName || '',
        avatar: null,
        location: normalizedLocation,
        role: ROLES.USER,
        verified: false, // Email not verified yet
        usernameSelected: false,
      });

      await newUser.save();

      // Generate verification token (24 hours expiry)
      const verificationToken = jwt.sign(
        {
          userId: newUser._id,
          email: newUser.email,
          type: 'email_verification',
        },
        process.env.JWT_SECRET,
        { expiresIn: '24h' }
      );

      // Save verification token to database
      newUser.verificationToken = verificationToken;
      newUser.verificationTokenExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000);
      await newUser.save();

      // Send verification email asynchronously without blocking registration
      const clientUrl = (clientOrigin || process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '');
      const verificationLink = `${clientUrl}/verify-email?token=${verificationToken}`;
      emailService.sendVerificationEmail(newUser.email, verificationLink)
        .then((emailResult) => {
          if (!emailResult.success) {
            console.warn('Failed to send verification email:', emailResult.error);
          }
        })
        .catch((error) => {
          console.error('Failed to send verification email error:', error);
        });

      // Realtime notification to Admins
      try {
        emitAdminNotification({
          type: 'user_registered',
          title: 'Người dùng mới đăng ký',
          message: `${newUser.email} (${newUser.firstName} ${newUser.lastName}) vừa tạo tài khoản Zivo mới.`,
          actor: {
            id: newUser._id,
            name: `${newUser.firstName} ${newUser.lastName}`.trim(),
            email: newUser.email,
          },
          targetId: String(newUser._id),
          targetType: 'User',
          link: 'users',
        });
        emitToAdmin('admin:user_registered', {
          user: {
            id: String(newUser._id),
            fullName: `${newUser.firstName} ${newUser.lastName}`.trim(),
            email: newUser.email,
            role: newUser.role,
            status: 'active',
            lastActive: new Date().toISOString(),
          },
        });
        emitStatsUpdate('user:registered');
      } catch (err) {
        console.error('Realtime emit user_registered error:', err);
      }

      return {
        success: true,
        statusCode: HTTP_STATUS.CREATED,
        message: 'Đăng ký thành công. Vui lòng kiểm tra email để xác thực tài khoản.',
        data: {
          userId: newUser._id,
          email: newUser.email,
          message: 'Một email xác thực đã được gửi đến ' + newUser.email,
        },
      };
    } catch (error) {
      console.error('Register error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  // Login user
  static async login(loginData) {
    try {
      const { email, password } = loginData;

      // Validation
      if (!email || !password) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: MESSAGES.MISSING_FIELDS,
        };
      }

      // Validate email format
      if (!validateEmail(email)) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: MESSAGES.INVALID_EMAIL,
        };
      }

      // Find user and select password field
      const user = await User.findOne({ email: email.toLowerCase() }).select('+password');

      if (!user) {
        return {
          success: false,
          statusCode: HTTP_STATUS.UNAUTHORIZED,
          message: MESSAGES.LOGIN_FAILED,
        };
      }

      const now = new Date();
      await AuthService.releaseExpiredBanIfNeeded(user, now);

      if (user.isBanned) {
        const banMessage = user.banUntil
          ? `Tài khoản đã bị khóa đến ${new Date(user.banUntil).toLocaleString('vi-VN')}`
          : 'Tài khoản đã bị khóa vĩnh viễn';

        return {
          success: false,
          statusCode: HTTP_STATUS.UNAUTHORIZED,
          message: banMessage,
          error: {
            banReason: user.banReason || '',
            banUntil: user.banUntil || null,
            isPermanent: !user.banUntil,
          },
        };
      }

      // Check if user is active
      if (!user.isActive) {
        return {
          success: false,
          statusCode: HTTP_STATUS.UNAUTHORIZED,
          message: 'Tài khoản này đã bị khóa',
        };
      }

      // Check if email is verified
      if (!user.verified) {
        return {
          success: false,
          statusCode: HTTP_STATUS.FORBIDDEN,
          message: 'Vui lòng xác thực email trước khi đăng nhập. Hãy kiểm tra email của bạn để nhận link xác thực.',
        };
      }

      // Compare passwords
      const isPasswordCorrect = await user.comparePassword(password);

      if (!isPasswordCorrect) {
        return {
          success: false,
          statusCode: HTTP_STATUS.UNAUTHORIZED,
          message: MESSAGES.LOGIN_FAILED,
        };
      }

      if (!user.role) {
        user.role = ROLES.USER;
        await user.save();
      }

      // Generate token with role for RBAC
      const roleToken = generateToken(user._id, user.email, user.role);

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: MESSAGES.LOGIN_SUCCESS,
        data: {
          user: user.toJSON(),
          token: roleToken,
        },
      };
    } catch (error) {
      console.error('Login error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  // Google login via Firebase Auth
  static async googleLogin(idToken) {
    try {
      if (!idToken) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Firebase ID Token không được cung cấp',
        };
      }

      // Verify token with Firebase Admin SDK
      let decodedToken;
      try {
        decodedToken = await firebaseAdmin.auth().verifyIdToken(idToken);
      } catch (tokenErr) {
        console.error('googleLogin verifyIdToken error:', tokenErr.message);
        return {
          success: false,
          statusCode: HTTP_STATUS.UNAUTHORIZED,
          message: `Xác thực Firebase Token thất bại: ${tokenErr.message || 'Token không hợp lệ hoặc Firebase Admin chưa được cấu hình trên server.'}`,
        };
      }

      const { email, name, picture, email_verified } = decodedToken;

      if (!email) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Không tìm thấy địa chỉ email trong Google token',
        };
      }

      let isNewUser = false;
      let user = await User.findOne({ email: email.toLowerCase() });

      if (user) {
        // If user is banned
        const now = new Date();
        await AuthService.releaseExpiredBanIfNeeded(user, now);

        if (user.isBanned) {
          const banMessage = user.banUntil
            ? `Tài khoản đã bị khóa đến ${new Date(user.banUntil).toLocaleString('vi-VN')}`
            : 'Tài khoản đã bị khóa vĩnh viễn';

          return {
            success: false,
            statusCode: HTTP_STATUS.UNAUTHORIZED,
            message: banMessage,
            error: {
              banReason: user.banReason || '',
              banUntil: user.banUntil || null,
              isPermanent: !user.banUntil,
            },
          };
        }

        // Check if user is active
        if (!user.isActive) {
          return {
            success: false,
            statusCode: HTTP_STATUS.UNAUTHORIZED,
            message: 'Tài khoản này đã bị khóa',
          };
        }

        // If user email wasn't verified, verify it since Google is trusted
        if (!user.verified) {
          user.verified = true;
          user.verificationToken = null;
          user.verificationTokenExpiry = null;
        }

        // Update avatar if not set
        if (!user.avatar && picture) {
          user.avatar = picture;
        }

        await user.save();
      } else {
        isNewUser = true;
        // Create new user for Google sign up
        // Split name into first and last name
        let firstName = '';
        let lastName = '';
        if (name) {
          const parts = name.trim().split(/\s+/);
          if (parts.length > 1) {
            lastName = parts[0];
            firstName = parts.slice(1).join(' ');
          } else {
            firstName = parts[0] || '';
          }
        }

        // Suggest a base username from email
        const emailPrefix = email.split('@')[0].replace(/[^a-zA-Z0-9_]/g, '');
        let username = emailPrefix;
        
        // Ensure username uniqueness
        let existingUser = await User.findOne({ username });
        let counter = 1;
        while (existingUser) {
          username = `${emailPrefix}${counter}`;
          existingUser = await User.findOne({ username });
          counter++;
        }

        user = new User({
          email: email.toLowerCase(),
          firstName,
          lastName,
          username,
          avatar: picture || null,
          verified: true, // Google accounts are verified
          usernameSelected: true, // Google already assigned valid name and username
          isActive: true,
          role: ROLES.USER,
        });

        try {
          await user.save();
        } catch (saveErr) {
          if (saveErr.code === 11000 && (String(saveErr.message).includes('phone') || String(saveErr.keyPattern?.phone).length > 0)) {
            console.warn('Handling legacy phone_1 index collision in MongoDB...');
            await User.collection.dropIndex('phone_1').catch(() => {});
            await User.syncIndexes().catch(() => {});
            await user.save();
          } else {
            throw saveErr;
          }
        }
      }

      // Generate app JWT
      const roleToken = generateToken(user._id, user.email, user.role);

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: isNewUser ? 'Tài khoản Google mới đã được tạo thành công' : 'Đăng nhập Google thành công',
        data: {
          user: user.toJSON(),
          token: roleToken,
          isNewUser,
        },
      };
    } catch (error) {
      console.error('Google login error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: 'Xác thực Google thất bại hoặc hết hạn',
        error: error.message,
      };
    }
  }

  // Get user by ID
  static async getUserById(userId) {
    try {
      const user = await User.findById(userId).populate('followers following');

      if (!user) {
        return {
          success: false,
          statusCode: HTTP_STATUS.NOT_FOUND,
          message: MESSAGES.USER_NOT_FOUND,
        };
      }

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        data: user,
      };
    } catch (error) {
      console.error('Get user error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  // Verify email
  static async verifyEmail(token) {
    try {
      if (!token) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Token xác thực không được cung cấp',
        };
      }

      // Verify JWT token
      let decoded;
      try {
        decoded = jwt.verify(token, process.env.JWT_SECRET);
      } catch (error) {
        if (error.name === 'TokenExpiredError') {
          return {
            success: false,
            statusCode: HTTP_STATUS.BAD_REQUEST,
            message: 'Token xác thực đã hết hạn. Vui lòng đăng ký lại.',
          };
        }
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Token xác thực không hợp lệ',
        };
      }

      // Find user
      const user = await User.findById(decoded.userId);

      if (!user) {
        return {
          success: false,
          statusCode: HTTP_STATUS.NOT_FOUND,
          message: 'Người dùng không tìm thấy',
        };
      }

      // Check if already verified
      if (user.verified) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Email đã được xác thực rồi',
        };
      }

      // Check token expiry date in database
      if (user.verificationTokenExpiry < new Date()) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Token xác thực đã hết hạn. Vui lòng đăng ký lại.',
        };
      }

      // Update user - mark as verified
      user.verified = true;
      user.verificationToken = null;
      user.verificationTokenExpiry = null;
      await user.save();

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: 'Email xác thực thành công! Bạn có thể đăng nhập ngay bây giờ.',
        data: {
          verified: true,
          email: user.email,
        },
      };
    } catch (error) {
      console.error('Verify email error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  // Update role (admin only)
  static async setUsername(userId, username) {
    try {
      // Validate username
      if (!username) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Vui lòng cung cấp username',
        };
      }

      // Validate username format
      if (!validateUsername(username)) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Tên người dùng phải có 3-20 ký tự, chỉ chứa chữ, số và dấu gạch dưới',
        };
      }

      // Check if username already exists
      const existingUser = await User.findOne({ username });
      if (existingUser) {
        return {
          success: false,
          statusCode: HTTP_STATUS.CONFLICT,
          message: MESSAGES.USERNAME_ALREADY_EXISTS,
        };
      }

      // Find user and ensure email is verified
      const user = await User.findById(userId);
      if (!user) {
        return {
          success: false,
          statusCode: HTTP_STATUS.NOT_FOUND,
          message: MESSAGES.USER_NOT_FOUND,
        };
      }

      if (!user.verified) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Email chưa được xác thực. Vui lòng xác thực email trước khi đặt username.',
        };
      }

      // Update username
      user.username = username;
      user.usernameSelected = true;
      await user.save();

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: 'Đặt username thành công',
        data: {
          username: user.username,
          user: user.toJSON(),
        },
      };
    } catch (error) {
      console.error('Set username error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  // Suggest username for logged-in user
  static async suggestUsername(userId) {
    try {
      const user = await User.findById(userId);

      if (!user) {
        return {
          success: false,
          statusCode: HTTP_STATUS.NOT_FOUND,
          message: MESSAGES.USER_NOT_FOUND,
        };
      }

      const firstName = (user.firstName || '').trim();
      const lastName = (user.lastName || '').trim();

      if (!firstName || !lastName) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Thiếu firstName hoặc lastName trong hồ sơ người dùng',
        };
      }

      // Create suggested usernames
      const baseUsername = (firstName + lastName).toLowerCase().replace(/\s/g, '');
      const suggestions = [
        baseUsername, // e.g., "johnsmith"
        `${firstName.toLowerCase()}_${lastName.toLowerCase()}`.replace(/\s/g, '_'), // e.g., "john_smith"
        `${firstName.charAt(0).toLowerCase()}${lastName.toLowerCase()}`.replace(/\s/g, ''), // e.g., "jsmith"
      ];

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: 'Gợi ý username thành công',
        data: {
          suggestions,
          note: 'Bạn có thể sử dụng một trong những gợi ý trên hoặc tạo username riêng của mình',
        },
      };
    } catch (error) {
      console.error('Suggest username error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  static async getAdminUserList(query = {}) {
    try {
      await User.updateMany(
        {
          isBanned: true,
          banUntil: { $ne: null, $lte: new Date() },
        },
        {
          $set: {
            isBanned: false,
            isActive: true,
            banUntil: null,
            unbannedAt: new Date(),
            unbannedBy: null,
          },
        }
      );

      const q = String(query.q || '').trim();
      const status = String(query.status || 'all').toLowerCase();
      const page = Math.max(Number(query.page) || 1, 1);
      const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);

      const filter = {};
      if (status === 'active') {
        filter.isBanned = false;
      }
      if (status === 'banned') {
        filter.isBanned = true;
      }

      if (q) {
        const regex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        filter.$or = [
          { email: regex },
          { username: regex },
          { firstName: regex },
          { lastName: regex },
        ];
      }

      const [total, activeUsers, bannedUsers, users] = await Promise.all([
        User.countDocuments(filter),
        User.countDocuments({ isBanned: false }),
        User.countDocuments({ isBanned: true }),
        User.find(filter)
          .select('username email firstName lastName role isBanned banReason banUntil isOnline lastSeen isActive')
          .sort({ createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit),
      ]);

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: 'Lấy danh sách người dùng thành công',
        data: {
          stats: {
            totalUsers: activeUsers + bannedUsers,
            activeUsers,
            bannedUsers,
          },
          items: users.map((user) => ({
            id: user._id,
            username: user.username,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            fullName: `${user.firstName || ''} ${user.lastName || ''}`.trim(),
            role: user.role,
            isActive: user.isActive,
            isBanned: user.isBanned,
            banReason: user.banReason || '',
            banUntil: user.banUntil || null,
            banType: user.isBanned ? (user.banUntil ? 'temporary' : 'permanent') : null,
            isOnline: !!user.isOnline,
            lastSeen: user.lastSeen || null,
          })),
          meta: {
            page,
            limit,
            total,
            hasMore: page * limit < total,
          },
        },
      };
    } catch (error) {
      console.error('Get admin user list error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  static async banUser(userId, adminUserId, payload = {}) {
    try {
      const reason = String(payload.reason || '').trim();
      const durationHours = Number(payload.durationHours);
      const now = new Date();

      if (!reason) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Vui lòng nhập lý do khóa tài khoản',
        };
      }

      if (String(userId) === String(adminUserId)) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Bạn không thể tự khóa tài khoản của chính mình',
        };
      }

      const user = await User.findById(userId);
      if (!user) {
        return {
          success: false,
          statusCode: HTTP_STATUS.NOT_FOUND,
          message: MESSAGES.USER_NOT_FOUND,
        };
      }

      if (user.role === ROLES.ADMIN) {
        return {
          success: false,
          statusCode: HTTP_STATUS.FORBIDDEN,
          message: 'Không thể khóa tài khoản admin',
        };
      }

      let banUntil = null;
      if (payload.banUntil) {
        banUntil = new Date(payload.banUntil);
      } else if (!Number.isNaN(durationHours) && durationHours > 0) {
        banUntil = new Date(now.getTime() + durationHours * 60 * 60 * 1000);
      }

      if (banUntil && Number.isNaN(banUntil.getTime())) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Thời gian khóa không hợp lệ',
        };
      }

      if (banUntil && banUntil <= now) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Thời gian khóa phải lớn hơn thời điểm hiện tại',
        };
      }

      user.isBanned = true;
      user.isActive = false;
      user.banReason = reason;
      user.banUntil = banUntil;
      user.bannedAt = now;
      user.bannedBy = adminUserId;
      user.unbannedAt = null;
      user.unbannedBy = null;
      await user.save();

      const closedRequestsResult = await UnbanRequest.updateMany(
        {
          user: user._id,
          status: 'pending',
        },
        {
          $set: {
            status: 'rejected',
            adminNote: 'Yêu cầu trước đó đã được đóng vì tài khoản bị khóa lại.',
            reviewedBy: adminUserId,
            reviewedAt: now,
          },
        }
      );

      // Realtime notification & sync
      try {
        emitAdminNotification({
          type: 'user_banned',
          title: 'Tài khoản đã bị khóa',
          message: `Tài khoản ${user.email} đã bị khóa (${banUntil ? 'Tạm thời' : 'Vĩnh viễn'}). Lý do: ${user.banReason}`,
          actor: { id: adminUserId },
          targetId: String(user._id),
          targetType: 'User',
          link: 'users',
        });
        emitToAdmin('admin:user_updated', {
          userId: String(user._id),
          status: 'locked',
          isBanned: true,
          banReason: user.banReason,
          banUntil: user.banUntil,
        });
        emitStatsUpdate('user:banned');
      } catch (err) {
        console.error('Realtime emit user_banned error:', err);
      }

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: 'Khóa tài khoản thành công',
        data: {
          id: user._id,
          isBanned: user.isBanned,
          banReason: user.banReason,
          banUntil: user.banUntil,
          banType: user.banUntil ? 'temporary' : 'permanent',
          closedPendingUnbanRequests: closedRequestsResult.modifiedCount || 0,
        },
      };
    } catch (error) {
      console.error('Ban user error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  static async unbanUser(userId, adminUserId) {
    try {
      const user = await User.findById(userId);
      if (!user) {
        return {
          success: false,
          statusCode: HTTP_STATUS.NOT_FOUND,
          message: MESSAGES.USER_NOT_FOUND,
        };
      }

      if (!user.isBanned) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Tài khoản này không ở trạng thái bị khóa',
        };
      }

      user.isBanned = false;
      user.isActive = true;
      user.banUntil = null;
      user.unbannedAt = new Date();
      user.unbannedBy = adminUserId;
      await user.save();

      // Realtime notification & sync
      try {
        emitAdminNotification({
          type: 'user_unbanned',
          title: 'Tài khoản đã được mở khóa',
          message: `Tài khoản ${user.email} đã được mở khóa thành công.`,
          actor: { id: adminUserId },
          targetId: String(user._id),
          targetType: 'User',
          link: 'users',
        });
        emitToAdmin('admin:user_updated', {
          userId: String(user._id),
          status: 'active',
          isBanned: false,
          banReason: '',
          banUntil: null,
        });
        emitStatsUpdate('user:unbanned');
      } catch (err) {
        console.error('Realtime emit user_unbanned error:', err);
      }

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: 'Mở khóa tài khoản thành công',
        data: {
          id: user._id,
          isBanned: user.isBanned,
          banReason: user.banReason || '',
          banUntil: user.banUntil,
          unbannedAt: user.unbannedAt,
        },
      };
    } catch (error) {
      console.error('Unban user error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  static async createUnbanRequest(payload = {}) {
    try {
      const email = String(payload.email || '').trim().toLowerCase();
      const reason = String(payload.reason || '').trim();

      if (!email || !reason) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Vui lòng cung cấp email và lý do yêu cầu mở khóa',
        };
      }

      if (!validateEmail(email)) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: MESSAGES.INVALID_EMAIL,
        };
      }

      const user = await User.findOne({ email }).select('_id email isBanned banUntil banReason');
      if (!user) {
        return {
          success: false,
          statusCode: HTTP_STATUS.NOT_FOUND,
          message: MESSAGES.USER_NOT_FOUND,
        };
      }

      if (!user.isBanned) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Tài khoản hiện không ở trạng thái bị khóa',
        };
      }

      if (user.banUntil) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Tài khoản đang bị khóa tạm thời, vui lòng chờ đến hạn mở khóa',
        };
      }

      const existingPending = await UnbanRequest.findOne({ user: user._id, status: 'pending' }).select('_id');
      if (existingPending) {
        return {
          success: false,
          statusCode: HTTP_STATUS.CONFLICT,
          message: 'Bạn đã gửi yêu cầu mở khóa trước đó, vui lòng chờ admin xử lý',
        };
      }

      const unbanRequest = await UnbanRequest.create({
        user: user._id,
        email: user.email,
        reason,
        status: 'pending',
        banReasonSnapshot: user.banReason || '',
      });

      // Realtime notification & sync to Admin
      try {
        emitAdminNotification({
          type: 'unban_request',
          title: 'Yêu cầu mở khóa tài khoản mới',
          message: `${user.email} vừa gửi lý do mở khóa: "${reason}"`,
          actor: {
            id: user._id,
            name: user.email,
            email: user.email,
          },
          targetId: String(unbanRequest._id),
          targetType: 'UnbanRequest',
          link: 'unbanRequests',
          metadata: {
            reason,
            banReasonSnapshot: user.banReason || '',
          },
        });
        emitToAdmin('admin:unban_request_created', {
          request: {
            id: String(unbanRequest._id),
            email: user.email,
            reason,
            status: 'pending',
            createdAt: unbanRequest.createdAt,
          },
        });
        emitStatsUpdate('unban_request:created');
      } catch (err) {
        console.error('Realtime emit unban_request_created error:', err);
      }

      return {
        success: true,
        statusCode: HTTP_STATUS.CREATED,
        message: 'Gửi yêu cầu mở khóa thành công',
        data: {
          id: unbanRequest._id,
          status: unbanRequest.status,
          createdAt: unbanRequest.createdAt,
        },
      };
    } catch (error) {
      console.error('Create unban request error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  static async getMyUnbanRequestHistory(query = {}) {
    try {
      const email = String(query.email || '').trim().toLowerCase();
      const page = Math.max(Number(query.page) || 1, 1);
      const limit = Math.min(Math.max(Number(query.limit) || 10, 1), 50);

      if (!email) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Vui lòng cung cấp email',
        };
      }

      if (!validateEmail(email)) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: MESSAGES.INVALID_EMAIL,
        };
      }

      const [total, requests] = await Promise.all([
        UnbanRequest.countDocuments({ email }),
        UnbanRequest.find({ email })
          .populate('reviewedBy', 'username firstName lastName email')
          .sort({ createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit),
      ]);

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: 'Lấy lịch sử yêu cầu mở khóa thành công',
        data: {
          items: requests,
          meta: {
            page,
            limit,
            total,
            hasMore: page * limit < total,
          },
        },
      };
    } catch (error) {
      console.error('Get my unban request history error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  static async getUnbanRequests(query = {}) {
    try {
      const status = String(query.status || 'pending').toLowerCase();
      const page = Math.max(Number(query.page) || 1, 1);
      const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);

      const filter = {};
      if (['pending', 'approved', 'rejected'].includes(status)) {
        filter.status = status;
      }

      const [total, requests] = await Promise.all([
        UnbanRequest.countDocuments(filter),
        UnbanRequest.find(filter)
          .populate('user', 'username firstName lastName email isBanned banUntil banReason')
          .populate('reviewedBy', 'username firstName lastName email')
          .sort({ createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit),
      ]);

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: 'Lấy danh sách yêu cầu mở khóa thành công',
        data: {
          items: requests,
          meta: {
            page,
            limit,
            total,
            hasMore: page * limit < total,
          },
        },
      };
    } catch (error) {
      console.error('Get unban requests error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  static async reviewUnbanRequest(requestId, adminUserId, payload = {}) {
    try {
      const decision = String(payload.decision || '').toLowerCase();
      const adminNote = String(payload.adminNote || '').trim();

      if (!['approve', 'reject'].includes(decision)) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'decision không hợp lệ. Chỉ chấp nhận: approve, reject',
        };
      }

      const request = await UnbanRequest.findById(requestId);
      if (!request) {
        return {
          success: false,
          statusCode: HTTP_STATUS.NOT_FOUND,
          message: 'Không tìm thấy yêu cầu mở khóa',
        };
      }

      if (request.status !== 'pending') {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Yêu cầu này đã được xử lý trước đó',
        };
      }

      request.status = decision === 'approve' ? 'approved' : 'rejected';
      request.adminNote = adminNote;
      request.reviewedBy = adminUserId;
      request.reviewedAt = new Date();

      let unbanResult = null;
      if (decision === 'approve') {
        const user = await User.findById(request.user);
        if (user && user.isBanned) {
          user.isBanned = false;
          user.isActive = true;
          user.banUntil = null;
          user.unbannedAt = new Date();
          user.unbannedBy = adminUserId;
          await user.save();

          unbanResult = {
            userId: user._id,
            unbannedAt: user.unbannedAt,
          };
        }

        await UnbanRequest.updateMany(
          {
            user: request.user,
            status: 'pending',
            _id: { $ne: request._id },
          },
          {
            $set: {
              status: 'rejected',
              adminNote: 'Yêu cầu được đóng vì tài khoản đã được mở khóa bởi một yêu cầu khác.',
              reviewedBy: adminUserId,
              reviewedAt: request.reviewedAt,
            },
          }
        );
      }

      await request.save();

      // Realtime notification & sync
      try {
        emitAdminNotification({
          type: 'unban_reviewed',
          title: `Yêu cầu mở khóa đã được ${decision === 'approve' ? 'chấp thuận' : 'từ chối'}`,
          message: `Yêu cầu của ${request.email} đã được admin xử lý (${decision === 'approve' ? 'Mở khóa' : 'Từ chối'}).`,
          actor: { id: adminUserId },
          targetId: String(request._id),
          targetType: 'UnbanRequest',
          link: 'unbanRequests',
          metadata: { decision, adminNote },
        });
        emitToAdmin('admin:unban_request_reviewed', {
          requestId: String(request._id),
          status: request.status,
          adminNote,
          unbanResult,
        });
        if (unbanResult) {
          emitToAdmin('admin:user_updated', {
            userId: String(unbanResult.userId),
            status: 'active',
            isBanned: false,
            banReason: '',
            banUntil: null,
          });
          emitStatsUpdate('user:unbanned');
        }
        emitStatsUpdate('unban_request:reviewed');
      } catch (err) {
        console.error('Realtime emit unban_reviewed error:', err);
      }

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: decision === 'approve' ? 'Duyệt yêu cầu mở khóa thành công' : 'Từ chối yêu cầu mở khóa thành công',
        data: {
          requestId: request._id,
          status: request.status,
          reviewedAt: request.reviewedAt,
          reviewedBy: request.reviewedBy,
          unbanResult,
        },
      };
    } catch (error) {
      console.error('Review unban request error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  // Update role (admin only)
  static async updateUserRole(userId, role) {
    try {
      const normalizedRole = String(role || '').toLowerCase();

      if (![ROLES.USER, ROLES.MODERATOR, ROLES.ADMIN].includes(normalizedRole)) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Role không hợp lệ. Chỉ chấp nhận: user, moderator, admin',
        };
      }

      const user = await User.findById(userId);

      if (!user) {
        return {
          success: false,
          statusCode: HTTP_STATUS.NOT_FOUND,
          message: MESSAGES.USER_NOT_FOUND,
        };
      }

      user.role = normalizedRole;
      await user.save();

      // Realtime notification & sync
      try {
        emitAdminNotification({
          type: 'user_role_changed',
          title: 'Phân quyền người dùng thay đổi',
          message: `Người dùng ${user.email} đã được đổi vai trò sang "${normalizedRole.toUpperCase()}".`,
          actor: { id: user._id, name: user.email },
          targetId: String(user._id),
          targetType: 'User',
          link: 'users',
        });
        emitToAdmin('admin:user_updated', {
          userId: String(user._id),
          role: normalizedRole,
        });
        emitStatsUpdate('user:role_updated');
      } catch (err) {
        console.error('Realtime emit user_role_changed error:', err);
      }

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: 'Cập nhật role thành công',
        data: user.toJSON(),
      };
    } catch (error) {
      console.error('Update role error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  // Get role-based redirect URL
  static async getRoleRedirection(user) {
    try {
      if (!user || !user.role) {
        return {
          success: false,
          statusCode: HTTP_STATUS.UNAUTHORIZED,
          message: 'Không có thông tin người dùng',
        };
      }

      let redirectUrl = '/home'; // Default for user role
      let roleName = 'Người dùng';

      if (user.role === ROLES.ADMIN) {
        redirectUrl = '/admin';
        roleName = 'Quản trị viên';
      } else if (user.role === ROLES.MODERATOR) {
        redirectUrl = '/moderator';
        roleName = 'Kiểm duyệt viên';
      }

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: 'Lấy trang redirect thành công',
        data: {
          role: user.role,
          roleName: roleName,
          redirectUrl: redirectUrl,
        },
      };
    } catch (error) {
      console.error('Get role redirection error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  // Check user verification status
  static async checkStatus(userId) {
    try {
      if (!mongoose.Types.ObjectId.isValid(userId)) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'User ID không hợp lệ',
        };
      }

      const user = await User.findById(userId).select('verified email usernameSelected');
      if (!user) {
        return {
          success: false,
          statusCode: HTTP_STATUS.NOT_FOUND,
          message: 'Không tìm thấy người dùng',
        };
      }

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: 'Lấy trạng thái người dùng thành công',
        data: {
          verified: user.verified,
          email: user.email,
          usernameSelected: user.usernameSelected,
        },
      };
    } catch (error) {
      console.error('Check status service error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  /**
   * Request password reset link by email
   */
  static async forgotPassword(email, clientOrigin) {
    try {
      if (!email || !email.trim()) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Vui lòng cung cấp địa chỉ email.',
        };
      }

      const cleanEmail = email.toLowerCase().trim();
      const user = await User.findOne({ email: cleanEmail });

      if (!user) {
        // Return a generic friendly response for privacy
        return {
          success: true,
          statusCode: HTTP_STATUS.OK,
          message: 'Nếu email tồn tại trong hệ thống, hướng dẫn đặt lại mật khẩu đã được gửi đến hòm thư của bạn.',
        };
      }

      if (user.isBanned) {
        return {
          success: false,
          statusCode: HTTP_STATUS.FORBIDDEN,
          message: 'Tài khoản của bạn đang bị khóa. Không thể đặt lại mật khẩu.',
        };
      }

      // Generate random 32-byte reset token
      const resetToken = crypto.randomBytes(32).toString('hex');
      user.resetPasswordToken = resetToken;
      user.resetPasswordExpiry = new Date(Date.now() + 60 * 60 * 1000); // Valid for 1 hour
      await user.save({ validateBeforeSave: false });

      // Generate reset URL dynamically from clientOrigin or env
      const clientUrl = (clientOrigin || process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '');
      const resetLink = `${clientUrl}/reset-password?token=${resetToken}&email=${encodeURIComponent(user.email)}`;

      if (process.env.NODE_ENV !== 'production') {
        console.log(`[DEV] Reset password link for ${user.email}: ${resetLink}`);
      }

      const mailResult = await emailService.sendResetPasswordEmail(user.email, resetLink);
      if (!mailResult?.success) {
        console.warn('Failed to send reset password email:', mailResult?.error);
        return {
          success: false,
          statusCode: HTTP_STATUS.SERVICE_UNAVAILABLE,
          message: 'Không thể gửi email đặt lại mật khẩu. Vui lòng kiểm tra cấu hình email máy chủ hoặc thử lại sau.',
          error: mailResult?.error || 'Email delivery failed',
        };
      }

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: 'Hướng dẫn đặt lại mật khẩu đã được gửi đến email của bạn. Vui lòng kiểm tra hộp thư (bao gồm cả thư rác / spam).',
      };
    } catch (error) {
      console.error('Forgot password service error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  /**
   * Reset password with token
   */
  static async resetPassword({ token, email, newPassword, confirmPassword }) {
    try {
      if (!token || !token.trim()) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Mã xác thực đặt lại mật khẩu không hợp lệ hoặc bị thiếu.',
        };
      }

      if (!newPassword || newPassword.length < 6) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Mật khẩu mới phải có ít nhất 6 ký tự.',
        };
      }

      if (confirmPassword && newPassword !== confirmPassword) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Mật khẩu xác nhận không khớp với mật khẩu mới.',
        };
      }

      const query = {
        resetPasswordToken: token.trim(),
        resetPasswordExpiry: { $gt: new Date() },
      };

      if (email && email.trim()) {
        query.email = email.toLowerCase().trim();
      }

      const user = await User.findOne(query);
      if (!user) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Liên kết đặt lại mật khẩu đã hết hạn hoặc không hợp lệ. Vui lòng gửi lại yêu cầu mới.',
        };
      }

      // Update password & clear token
      user.password = newPassword;
      user.resetPasswordToken = null;
      user.resetPasswordExpiry = null;
      await user.save();

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: 'Đặt lại mật khẩu thành công! Bạn có thể đăng nhập bằng mật khẩu mới ngay bây giờ.',
      };
    } catch (error) {
      console.error('Reset password service error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }

  // Change password for logged-in user
  static async changePassword(userId, currentPassword, newPassword, confirmPassword) {
    try {
      if (!currentPassword || !newPassword) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Vui lòng cung cấp mật khẩu hiện tại và mật khẩu mới.',
        };
      }

      if (confirmPassword && newPassword !== confirmPassword) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Mật khẩu xác nhận không khớp.',
        };
      }

      if (!validatePassword(newPassword)) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Mật khẩu mới phải có ít nhất 6 ký tự.',
        };
      }

      const user = await User.findById(userId).select('+password');
      if (!user) {
        return {
          success: false,
          statusCode: HTTP_STATUS.NOT_FOUND,
          message: MESSAGES.USER_NOT_FOUND,
        };
      }

      // Check current password if user has password set
      if (user.password) {
        const isMatch = await user.comparePassword(currentPassword);
        if (!isMatch) {
          return {
            success: false,
            statusCode: HTTP_STATUS.BAD_REQUEST,
            message: 'Mật khẩu hiện tại không chính xác.',
          };
        }
      }

      if (currentPassword === newPassword) {
        return {
          success: false,
          statusCode: HTTP_STATUS.BAD_REQUEST,
          message: 'Mật khẩu mới không được trùng với mật khẩu hiện tại.',
        };
      }

      // Check 30-day cooldown for password change
      const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
      if (user.lastPasswordChangedAt) {
        const elapsed = Date.now() - new Date(user.lastPasswordChangedAt).getTime();
        if (elapsed < THIRTY_DAYS_MS) {
          const daysRemaining = Math.ceil((THIRTY_DAYS_MS - elapsed) / (24 * 60 * 60 * 1000));
          return {
            success: false,
            statusCode: HTTP_STATUS.BAD_REQUEST,
            message: `Bạn chỉ có thể đổi mật khẩu 30 ngày một lần. Vui lòng thử lại sau ${daysRemaining} ngày nữa.`,
            daysRemaining,
          };
        }
      }

      user.password = newPassword;
      user.lastPasswordChangedAt = new Date();
      await user.save();

      return {
        success: true,
        statusCode: HTTP_STATUS.OK,
        message: 'Đổi mật khẩu thành công.',
        data: {
          lastPasswordChangedAt: user.lastPasswordChangedAt,
        },
      };
    } catch (error) {
      console.error('Change password service error:', error);
      return {
        success: false,
        statusCode: HTTP_STATUS.INTERNAL_SERVER_ERROR,
        message: MESSAGES.INTERNAL_SERVER_ERROR,
        error: error.message,
      };
    }
  }
}

module.exports = AuthService;
