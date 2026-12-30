const mongoose = require('mongoose');

const deviceBanSchema = new mongoose.Schema({
  deviceId: {
    type: String,
    required: true,
    trim: true,
    index: true
  },
  // Individual hardware anchor hashes (e.g. "mb:<sha256>", "disk:<sha256>", "mac:<sha256>")
  // Matching ANY anchor within the same application blocks the physical PC even after
  // Windows reset, OS reinstall, or single-part change.
  signals: {
    type: [String],
    default: [],
    index: true
  },
  username: {
    type: String,
    default: null,
    trim: true
  },
  reason: {
    type: String,
    default: 'Manual device ban'
  },
  bannedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  applicationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Application',
    default: null,
    index: true
  },
  permanent: {
    type: Boolean,
    default: true
  },
  expiresAt: {
    type: Date,
    default: null
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
}, { timestamps: true });

// Per-application isolation: banning a device in one app never blocks or appears in another app
deviceBanSchema.index({ applicationId: 1, deviceId: 1 }, { unique: true });
deviceBanSchema.index({ applicationId: 1, signals: 1 });
deviceBanSchema.index({ applicationId: 1, createdAt: -1 });
// Auto-expire non-permanent device bans
deviceBanSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, sparse: true });

module.exports = mongoose.model('DeviceBan', deviceBanSchema);
