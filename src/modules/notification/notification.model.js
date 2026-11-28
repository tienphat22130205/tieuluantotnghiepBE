const mongoose = require('mongoose');

const notificationSchema = new mongoose.Schema(
  {
    recipient: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    actor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    type: {
      type: String,
      enum: ['like', 'comment', 'share', 'friend_request', 'friend_accept', 'follow', 'post_deleted', 'comment_deleted'],
      required: true,
      index: true,
    },
    post: {
      type: mongoose.Schema.Types.ObjectId,
      refPath: 'postModel',
      default: null,
    },
    postModel: {
      type: String,
      enum: ['Post', 'GroupPost'],
      default: 'Post',
    },
    friendRequest: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FriendRequest',
      default: null,
    },
    message: {
      type: String,
      default: '',
      trim: true,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    isRead: {
      type: Boolean,
      default: false,
      index: true,
    },
    readAt: {
      type: Date,
      default: null,
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model('Notification', notificationSchema);
