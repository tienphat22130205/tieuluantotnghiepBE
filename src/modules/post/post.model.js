const mongoose = require('mongoose');

const aiModerationFields = {
  decision: {
    type: String,
    enum: ['APPROVED', 'FLAGGED_FOR_REVIEW', 'REJECTED'],
    default: 'APPROVED',
    index: true,
  },
  safetyScore: {
    type: Number,
    default: 1.0,
  },
  violationCategories: [
    {
      type: String,
      trim: true,
    },
  ],
  toxicKeywordsFound: [
    {
      type: String,
      trim: true,
    },
  ],
  reasons: [
    {
      type: String,
      trim: true,
    },
  ],
  reviewedByModerator: {
    type: Boolean,
    default: false,
  },
  reviewedAt: {
    type: Date,
    default: null,
  },
  reviewedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
  },
};

const postSchema = new mongoose.Schema(
  {
    author: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    content: {
      type: String,
      default: '',
      trim: true,
    },
    images: [
      {
        type: String,
        trim: true,
      },
    ],
    hashtags: [
      {
        type: String,
        trim: true,
      },
    ],
    location: {
      lat: {
        type: Number,
        default: null,
      },
      lng: {
        type: Number,
        default: null,
      },
      placeName: {
        type: String,
        default: '',
        trim: true,
      },
      city: {
        type: String,
        default: '',
        trim: true,
      },
      region: {
        type: String,
        default: '',
        trim: true,
      },
      country: {
        type: String,
        default: '',
        trim: true,
      },
      source: {
        type: String,
        enum: ['gps', 'ip', 'manual', 'unknown', null, ''],
        default: 'unknown',
      },
      isApproximate: {
        type: Boolean,
        default: false,
      },
    },
    visibility: {
      type: String,
      enum: ['public', 'friends', 'private'],
      default: 'public',
    },
    postType: {
      type: String,
      enum: ['image', 'avatar_update', 'status', 'share'],
      default: 'image',
    },
    sharedPost: {
      type: mongoose.Schema.Types.ObjectId,
      refPath: 'sharedPostModel',
      default: null,
    },
    sharedPostModel: {
      type: String,
      enum: ['Post', 'GroupPost'],
      default: 'Post',
    },
    likes: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
      },
    ],
    comments: [
      {
        user: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'User',
          required: true,
        },
        content: {
          type: String,
          required: true,
          trim: true,
        },
        replyTo: {
          type: mongoose.Schema.Types.ObjectId,
          default: null,
        },
        createdAt: {
          type: Date,
          default: Date.now,
        },
        aiModeration: aiModerationFields,
      },
    ],
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
    deletedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    deletionReason: {
      type: String,
      default: '',
      trim: true,
      maxlength: [500, 'Lý do xóa không được vượt quá 500 ký tự'],
    },
    aiModeration: aiModerationFields,
  },
  {
    timestamps: true,
  }
);

postSchema.index({ isDeleted: 1, createdAt: -1 });

module.exports = mongoose.model('Post', postSchema);
