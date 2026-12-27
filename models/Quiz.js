const mongoose = require('mongoose');

const questionSchema = new mongoose.Schema({
  question: {
    type: String,
    required: true,
    trim: true
  },
  options: [{
    type: String,
    trim: true
  }],
  answer: {
    type: String,
    required: false,
    default: '',
    trim: true
  },
  explanation: {
    type: String,
    trim: true,
    default: ''
  },
  marks: {
    type: Number,
    default: 1,
    min: 0
  },
  type: {
    type: String,
    default: 'mcq'
  },
  difficulty: {
    type: String,
    default: 'medium'
  },
  imageUrl: {
    type: String,
    trim: true,
    default: ''
  },
  timeLimit: {
    type: Number,
    default: null
  }
}, { strict: false });

const quizSchema = new mongoose.Schema({
  title: {
    type: String,
    required: true,
    trim: true
  },
  description: {
    type: String,
    trim: true,
    default: ''
  },
  questions: [questionSchema],
  numQuestions: {
    type: Number,
    default: 1,
    min: 0
  },
  totalMarks: {
    type: Number,
    default: 0
  },
  duration: {
    type: Number,
    default: 30,
    min: 1
  },
  timerMode: {
    type: String,
    enum: ['overall', 'per-question'],
    default: 'overall'
  },
  perQuestionDuration: {
    type: Number,
    default: 60,
    min: 5
  },
  difficulty: {
    type: String,
    default: 'medium'
  },
  questionType: {
    type: String,
    default: 'mcq'
  },
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  folderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Folder',
    default: null
  },
  createdBy: {
    type: String,
    required: true
  },
  sharedWith: [{
    type: String,
    lowercase: true,
    trim: true
  }],
  isPublished: {
    type: Boolean,
    default: false
  },
  publishedAt: {
    type: Date,
    default: null
  },
  // Quiz Scheduling Fields
  isScheduled: {
    type: Boolean,
    default: false
  },
  startDate: {
    type: Date,
    default: null
  },
  startTime: {
    type: String, // Format: "HH:MM" (24-hour)
    default: null
  },
  endDate: {
    type: Date,
    default: null
  },
  endTime: {
    type: String, // Format: "HH:MM" (24-hour)
    default: null
  },
  timezone: {
    type: String,
    default: 'Asia/Kolkata'
  },
  passingGrade: {
    type: Number,
    default: 40,
    min: 0,
    max: 100,
    description: 'Percentage score required to pass (0-100)'
  },
  // 🌐 Public Open-Web Proctored Quiz Configuration
  isPublicLinkEnabled: {
    type: Boolean,
    default: true
  },
  shortCode: {
    type: String,
    unique: true,
    sparse: true,
    trim: true,
    uppercase: true
  },
  publicRegistrationConfig: {
    requireName: { type: Boolean, default: true },
    nameLabel: { type: String, default: 'Full Name' },
    requireRollNo: { type: Boolean, default: true },
    rollNoLabel: { type: String, default: 'Roll Number / USN / Reg No' },
    requireAcademicLevel: { type: Boolean, default: true },
    academicLevelLabel: { type: String, default: 'Academic Level / Class' },
    academicLevels: {
      type: [String],
      default: [
        'High School (8th - 10th)',
        '1st PUC / 11th Grade',
        '2nd PUC / 12th Grade',
        'Diploma',
        'Undergraduate - 1st Year',
        'Undergraduate - 2nd Year',
        'Undergraduate - 3rd Year',
        'Undergraduate - 4th Year',
        'Postgraduate / Masters',
        'Other'
      ]
    },
    requireSection: { type: Boolean, default: false },
    sectionLabel: { type: String, default: 'Section / Division' },
    requireBranch: { type: Boolean, default: false },
    branchLabel: { type: String, default: 'Stream / Branch / Department' },
    requireEmail: { type: Boolean, default: false },
    requirePhone: { type: Boolean, default: false },
    allowInstantResults: { type: Boolean, default: true }
  }
}, {
  timestamps: true
});

// Index for faster queries
quizSchema.index({ userId: 1, createdAt: -1 });
quizSchema.index({ sharedWith: 1, createdAt: -1 });
quizSchema.index({ shortCode: 1 });
quizSchema.index({ title: 'text', description: 'text' });

// Method to check if quiz is currently accessible
quizSchema.methods.isAccessible = function () {
  // If not scheduled, always accessible
  if (!this.isScheduled) {
    return {
      accessible: true,
      message: 'Quiz is available'
    };
  }

  const now = new Date();

  // Combine date and time for start
  const startDateTime = new Date(this.startDate);
  if (this.startTime) {
    const [hours, minutes] = this.startTime.split(':');
    startDateTime.setHours(parseInt(hours), parseInt(minutes), 0, 0);
  }

  // Combine date and time for end
  const endDateTime = new Date(this.endDate);
  if (this.endTime) {
    const [hours, minutes] = this.endTime.split(':');
    endDateTime.setHours(parseInt(hours), parseInt(minutes), 0, 0);
  }

  // Check if quiz hasn't started yet
  if (now < startDateTime) {
    return {
      accessible: false,
      message: `Quiz will start on ${startDateTime.toLocaleString('en-IN', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: this.timezone
      })}`,
      startsAt: startDateTime
    };
  }

  // Check if quiz has ended
  if (now > endDateTime) {
    return {
      accessible: false,
      message: `Quiz ended on ${endDateTime.toLocaleString('en-IN', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: this.timezone
      })}`,
      endedAt: endDateTime
    };
  }

  // Quiz is currently active
  return {
    accessible: true,
    message: 'Quiz is currently active',
    endsAt: endDateTime
  };
};

// Pre-save middleware to calculate numQuestions and totalMarks
quizSchema.pre('save', function (next) {
  this.numQuestions = this.questions.length;
  this.totalMarks = this.questions.reduce((sum, q) => sum + (q.marks || 1), 0);
  next();
});

const Quiz = mongoose.model('Quiz', quizSchema);

module.exports = Quiz;