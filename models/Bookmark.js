const mongoose = require('mongoose');

const questionSchema = new mongoose.Schema({
  id: String,
  type: {
    type: String,
    default: 'mcq'
  },
  question: {
    type: String,
    required: true
  },
  options: [String],
  answer: String,
  explanation: String,
  imageUrl: String,
  marks: Number,
  difficulty: String,
  timeLimit: {
    type: Number,
    default: null
  }
}, { _id: false, strict: false });

const bookmarkSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  folderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Folder'
  },
  // Support for full quiz bookmarks
  type: {
    type: String,
    enum: ['question', 'quiz'],
    default: 'question'
  },
  // For single question bookmarks
  question: {
    id: String,
    type: {
      type: String,
      default: 'mcq'
    },
    question: String,
    options: [String],
    answer: String,
    explanation: String,
    imageUrl: String,
    marks: Number,
    difficulty: String,
    timeLimit: {
      type: Number,
      default: null
    }
  },
  // For full quiz bookmarks
  quiz: {
    title: String,
    description: String,
    questions: [questionSchema],
    numQuestions: Number,
    questionType: String,
    duration: Number,
    timerMode: String,
    perQuestionDuration: Number,
    difficulty: String
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
}, { strict: false });

module.exports = mongoose.model('Bookmark', bookmarkSchema);
