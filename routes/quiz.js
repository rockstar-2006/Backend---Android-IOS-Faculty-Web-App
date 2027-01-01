const express = require('express');
const Quiz = require('../models/Quiz');
const Student = require('../models/Student');
const Folder = require('../models/Folder');
const Bookmark = require('../models/Bookmark');
const { protect } = require('../middleware/auth');
const emailService = require('../services/emailService');
const quizCache = require('../utils/quizCache');
const router = express.Router();

function generateShortCode() {
  const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

function normalizeQuestionTimeLimit(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const parsed = Math.round(Number(value));
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.max(5, parsed);
}

// Get all quizzes with attempt statistics
router.get('/results/all', protect, async (req, res) => {
  try {
    const QuizAttempt = require('../models/QuizAttempt');

    const quizzes = await Quiz.find({ userId: req.user._id })
      .sort('-createdAt')
      .lean();

    const quizzesWithStats = await Promise.all(
      quizzes.map(async (quiz) => {
        const attempts = await QuizAttempt.find({
          quizId: quiz._id,
          teacherId: req.user._id
        });

        const submittedAttempts = attempts.filter(a => a.status === 'submitted' || a.status === 'graded' || a.status === 'blocked');
        const averageScore = submittedAttempts.length > 0
          ? submittedAttempts.reduce((sum, a) => sum + (a.percentage || 0), 0) / submittedAttempts.length
          : 0;

        return {
          ...quiz,
          attemptCount: attempts.length,
          submittedCount: submittedAttempts.length,
          averageScore
        };
      })
    );

    res.json(quizzesWithStats);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// Get all quizzes
router.get('/all', protect, async (req, res) => {
  try {
    const quizzes = await Quiz.find({ userId: req.user._id })
      .populate('folderId')
      .sort('-createdAt');
    res.json(quizzes);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// Get quiz by ID
router.get('/:id', protect, async (req, res) => {
  try {
    const quiz = await Quiz.findOne({
      _id: req.params.id,
      userId: req.user._id
    }).populate('folderId');

    if (!quiz) {
      return res.status(404).json({ message: 'Quiz not found' });
    }
    res.json(quiz);
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

// Save quiz
router.post('/save', express.json({ limit: '50mb' }), express.urlencoded({ limit: '50mb', extended: true }), protect, async (req, res) => {
  try {
    console.log('📝 Saving quiz for user:', req.user.email);

    const {
      title,
      description,
      questions,
      duration,
      timerMode,
      perQuestionDuration,
      difficulty,
      questionType,
      isScheduled,
      startDate,
      startTime,
      endDate,
      endTime,
      timezone
    } = req.body;

    // Validate required fields
    if (!title || !title.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Quiz title is required'
      });
    }

    if (!questions || !Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'At least one question is required'
      });
    }

    // Validate and normalize each question
    const validatedQuestions = [];
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const qText = (q.question || `Question ${i + 1}`).trim();

      let qType = q.type || 'mcq';
      let options = Array.isArray(q.options) 
        ? q.options.map(o => String(typeof o === 'object' && o !== null ? (o.text || '') : o).trim()).filter(Boolean)
        : [];

      // If marked as mcq but has no options, adjust to short-answer
      if (qType === 'mcq' && options.length === 0) {
        qType = 'short-answer';
      } else if ((qType === 'truefalse' || qType === 'true-false') && options.length === 0) {
        options = ['True', 'False'];
      } else if (qType === 'mcq' && options.length === 1) {
        options.push('None of the above');
      }

      // Determine answer fallback
      let ans = String(q.correctAnswer || q.answer || '').trim();
      if (!ans && options.length > 0) {
        ans = options[0];
      }

      validatedQuestions.push({
        question: qText,
        options: options,
        answer: ans,
        explanation: q.explanation || '',
        marks: Number(q.marks) || 1,
        type: qType,
        difficulty: q.difficulty || 'medium',
        imageUrl: q.imageUrl || '',
        timeLimit: normalizeQuestionTimeLimit(q.timeLimit)
      });
    }

    // Calculate total marks
    const totalMarks = validatedQuestions.reduce((sum, q) => sum + (q.marks || 1), 0);

    // Create quiz object
    const safeDuration = Math.max(1, parseInt(duration) || 30);
    const quizData = {
      title: title.trim(),
      description: (description || `Quiz with ${validatedQuestions.length} questions`).trim(),
      questions: validatedQuestions,
      numQuestions: validatedQuestions.length,
      totalMarks: totalMarks,
      duration: safeDuration,
      difficulty: difficulty || 'medium',
      questionType: questionType || 'mcq',
      userId: req.user._id,
      createdBy: req.user.email,
      sharedWith: [], // Initialize empty shared list
      isScheduled: isScheduled || false,
      startDate: startDate || null,
      startTime: startTime || null,
      endDate: endDate || null,
      endTime: endTime || null,
      shortCode: req.body.shortCode || generateShortCode(),
      isPublicLinkEnabled: req.body.isPublicLinkEnabled !== false,
      publicRegistrationConfig: req.body.publicRegistrationConfig || {},
      timerMode: timerMode === 'per-question' ? 'per-question' : 'overall',
      perQuestionDuration: Number(perQuestionDuration) >= 5 ? Number(perQuestionDuration) : 60,
      timezone: timezone || 'Asia/Kolkata'
    };

    const quiz = new Quiz(quizData);
    await quiz.save();

    console.log('✅ Quiz saved successfully. ID:', quiz._id);

    // 📌 Auto-sync saved quiz into faculty's Bookmarks library
    try {
      const folderName = title.trim();
      let folder = await Folder.findOne({ userId: req.user._id, name: folderName });
      if (!folder) {
        folder = await Folder.create({ name: folderName, userId: req.user._id });
      }

      for (const q of validatedQuestions) {
        const qText = (q.question || '').trim();
        if (!qText) continue;

        const existingBm = await Bookmark.findOne({
          userId: req.user._id,
          folderId: folder._id,
          'question.question': qText
        });

        if (!existingBm) {
          await Bookmark.create({
            userId: req.user._id,
            folderId: folder._id,
            type: 'question',
            question: q
          });
        }
      }

      const existingQuizBm = await Bookmark.findOne({
        userId: req.user._id,
        folderId: folder._id,
        type: 'quiz',
        'quiz.title': folderName
      });

      if (!existingQuizBm) {
        await Bookmark.create({
          userId: req.user._id,
          folderId: folder._id,
          type: 'quiz',
          quiz: {
            title: folderName,
            description: quizData.description,
            questions: validatedQuestions,
            numQuestions: validatedQuestions.length,
            questionType: quizData.questionType,
            duration: quizData.duration,
            timerMode: quizData.timerMode,
            perQuestionDuration: quizData.perQuestionDuration,
            difficulty: quizData.difficulty
          }
        });
      }
      console.log('📌 Auto-bookmarked quiz into faculty library:', folderName);
    } catch (bmErr) {
      console.warn('⚠️ Auto-bookmark non-fatal error:', bmErr.message);
    }

    res.json({
      success: true,
      message: 'Quiz saved successfully and synced to Question Bank',
      quizId: quiz._id,
      quiz: quiz
    });

  } catch (error) {
    console.error('❌ Error saving quiz:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to save quiz',
      error: error.message
    });
  }
});

// 📌 Bookmark an existing quiz into faculty's library
router.post('/:id/bookmark', protect, async (req, res) => {
  try {
    const quiz = await Quiz.findOne({
      _id: req.params.id,
      userId: req.user._id
    });

    if (!quiz) {
      return res.status(404).json({ success: false, message: 'Quiz not found' });
    }

    const folderName = (quiz.title || 'Assessment').trim();

    let folder = await Folder.findOne({ userId: req.user._id, name: folderName });
    if (!folder) {
      folder = await Folder.create({ name: folderName, userId: req.user._id });
    }

    let questionsAdded = 0;
    const questions = quiz.questions || [];

    for (const q of questions) {
      const qText = (q.question || '').trim();
      if (!qText) continue;

      const existingBm = await Bookmark.findOne({
        userId: req.user._id,
        folderId: folder._id,
        'question.question': qText
      });

      if (!existingBm) {
        await Bookmark.create({
          userId: req.user._id,
          folderId: folder._id,
          type: 'question',
          question: {
            id: q.id || q._id?.toString(),
            type: q.type || 'mcq',
            question: qText,
            options: q.options || [],
            answer: q.answer || q.correctAnswer || '',
            explanation: q.explanation || '',
            imageUrl: q.imageUrl || '',
            marks: q.marks || 1,
            difficulty: q.difficulty || 'medium',
            timeLimit: normalizeQuestionTimeLimit(q.timeLimit)
          }
        });
        questionsAdded++;
      }
    }

    const existingQuizBm = await Bookmark.findOne({
      userId: req.user._id,
      folderId: folder._id,
      type: 'quiz',
      'quiz.title': folderName
    });

    if (!existingQuizBm) {
      await Bookmark.create({
        userId: req.user._id,
        folderId: folder._id,
        type: 'quiz',
        quiz: {
          title: folderName,
          description: quiz.description,
          questions: questions,
          numQuestions: questions.length,
          questionType: quiz.questionType || 'mcq',
          duration: quiz.duration || 30,
          timerMode: quiz.timerMode || 'overall',
          perQuestionDuration: quiz.perQuestionDuration || 60,
          difficulty: quiz.difficulty || 'medium'
        }
      });
    }

    res.json({
      success: true,
      message: `Successfully bookmarked "${folderName}" (${questions.length} questions) to your Question Bank folder!`,
      folderId: folder._id,
      folderName: folder.name,
      questionsAdded,
      totalQuestions: questions.length
    });
  } catch (error) {
    console.error('Quiz bookmark error:', error);
    res.status(500).json({ success: false, message: 'Failed to bookmark quiz', error: error.message });
  }
});

// Update quiz
router.put('/:id', express.json({ limit: '50mb' }), express.urlencoded({ limit: '50mb', extended: true }), protect, async (req, res) => {
  try {
    console.log('🔄 Updating quiz:', req.params.id);

    const {
      title,
      description,
      questions,
      duration,
      timerMode,
      perQuestionDuration,
      difficulty,
      questionType,
      isScheduled,
      startDate,
      startTime,
      endDate,
      endTime,
      timezone,
      isPublicLinkEnabled,
      publicRegistrationConfig
    } = req.body;

    // Prepare update data
    const updateData = {
      title,
      description,
      difficulty,
      questionType,
      isScheduled,
      startDate,
      startTime,
      endDate,
      endTime,
      timezone,
      updatedAt: Date.now()
    };

    if (typeof duration !== 'undefined') {
      updateData.duration = Math.max(1, parseInt(duration) || 30);
    }

    if (typeof isPublicLinkEnabled !== 'undefined') {
      updateData.isPublicLinkEnabled = isPublicLinkEnabled;
    }
    if (publicRegistrationConfig) {
      updateData.publicRegistrationConfig = publicRegistrationConfig;
    }
    if (timerMode === 'overall' || timerMode === 'per-question') {
      updateData.timerMode = timerMode;
    }
    if (typeof perQuestionDuration !== 'undefined' && Number(perQuestionDuration) >= 5) {
      updateData.perQuestionDuration = Number(perQuestionDuration);
    }

    // If updating questions, validate and process them
    if (questions && Array.isArray(questions)) {
      const validatedQuestions = questions.map(q => ({
        question: q.question.trim(),
        options: q.options || [],
        answer: q.correctAnswer || q.answer || '',
        explanation: q.explanation || '',
        marks: q.marks || 1,
        type: q.type || 'mcq',
        difficulty: q.difficulty || 'medium',
        imageUrl: q.imageUrl || '',
        timeLimit: normalizeQuestionTimeLimit(q.timeLimit)
      }));

      // Calculate total marks
      const totalMarks = validatedQuestions.reduce((sum, q) => sum + (q.marks || 1), 0);

      updateData.questions = validatedQuestions;
      updateData.numQuestions = validatedQuestions.length;
      updateData.totalMarks = totalMarks;
    }

    const quiz = await Quiz.findOneAndUpdate(
      { _id: req.params.id, userId: req.user._id },
      updateData,
      { new: true, runValidators: true }
    );

    if (!quiz) {
      return res.status(404).json({
        success: false,
        message: 'Quiz not found or unauthorized'
      });
    }

    // Invalidate RAM cache so updates are immediate
    quizCache.del(req.params.id);
    console.log('✅ Quiz updated successfully and cache invalidated');

    res.json({
      success: true,
      message: 'Quiz updated successfully',
      quiz
    });
  } catch (error) {
    console.error('❌ Error updating quiz:', error);
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
});

// Configure public registration form & timer
router.put('/:id/public-config', protect, async (req, res) => {
  try {
    const { isPublicLinkEnabled, publicRegistrationConfig, duration, timerMode, perQuestionDuration } = req.body;
    const update = {};
    if (typeof isPublicLinkEnabled !== 'undefined') update.isPublicLinkEnabled = isPublicLinkEnabled;
    if (publicRegistrationConfig) update.publicRegistrationConfig = publicRegistrationConfig;
    if (typeof duration !== 'undefined' && Number(duration) > 0) update.duration = Number(duration);
    if (timerMode === 'overall' || timerMode === 'per-question') update.timerMode = timerMode;
    if (typeof perQuestionDuration !== 'undefined' && Number(perQuestionDuration) >= 5) update.perQuestionDuration = Number(perQuestionDuration);

    const quiz = await Quiz.findOneAndUpdate(
      { _id: req.params.id, userId: req.user._id },
      { $set: update },
      { new: true }
    );

    if (!quiz) {
      return res.status(404).json({ success: false, message: 'Quiz not found' });
    }

    quizCache.del(req.params.id);

    res.json({
      success: true,
      message: 'Public registration form & timer settings updated successfully',
      isPublicLinkEnabled: quiz.isPublicLinkEnabled,
      publicRegistrationConfig: quiz.publicRegistrationConfig,
      duration: quiz.duration,
      timerMode: quiz.timerMode || 'overall',
      perQuestionDuration: quiz.perQuestionDuration || 60
    });
  } catch (error) {
    console.error('Error updating public config:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// Delete quiz
router.delete('/:id', protect, async (req, res) => {
  try {
    const quiz = await Quiz.findOneAndDelete({
      _id: req.params.id,
      userId: req.user._id
    });

    if (!quiz) {
      return res.status(404).json({
        success: false,
        message: 'Quiz not found'
      });
    }

    // Invalidate RAM cache
    quizCache.del(req.params.id);

    res.json({
      success: true,
      message: 'Quiz deleted successfully'
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
});

// Share quiz with students
router.post('/share', protect, async (req, res) => {
  try {
    const { quizId, studentEmails } = req.body;

    console.log('📨 Sharing quiz:', quizId, 'with emails:', studentEmails);
    console.log('👤 Teacher:', req.user.email);

    // Find the quiz
    const quiz = await Quiz.findOne({
      _id: quizId,
      userId: req.user._id
    });

    if (!quiz) {
      return res.status(404).json({
        success: false,
        message: 'Quiz not found or unauthorized'
      });
    }

    // Get existing students from database
    const allStudents = await Student.find({}, 'email name');
    const existingEmails = allStudents.map(s => s.email.toLowerCase());
    const studentMap = new Map(allStudents.map(s => [s.email.toLowerCase(), s]));

    const shared = [];
    const failed = [];

    // Add each valid student email to sharedWith array
    for (const email of studentEmails) {
      const normalizedEmail = email.toLowerCase().trim();

      if (!normalizedEmail) continue;

      // Check if student exists in system
      if (!existingEmails.includes(normalizedEmail)) {
        failed.push({
          email: normalizedEmail,
          reason: 'Student not found in system. Please upload student list first.'
        });
        continue;
      }

      // Add to shared list if not already present
      if (!quiz.sharedWith.includes(normalizedEmail)) {
        quiz.sharedWith.push(normalizedEmail);
        shared.push({
          email: normalizedEmail,
          name: studentMap.get(normalizedEmail)?.name || 'Unknown',
          sharedAt: new Date(),
          status: 'new'
        });
      } else {
        // Already shared, but user wants to "update"
        shared.push({
          email: normalizedEmail,
          name: studentMap.get(normalizedEmail)?.name || 'Unknown',
          sharedAt: new Date(),
          status: 'updated'
        });
      }
    }

    // Save the updated quiz
    await quiz.save();
    quizCache.del(quizId);

    console.log('✅ Quiz shared (Android) successfully. Shared:', shared.length, 'Failed:', failed.length);

    // Prepare response
    const response = {
      success: true,
      message: `Quiz "${quiz.title}" shared with ${shared.length} student(s) for Android`,
      shared,
      failed: failed.length > 0 ? failed : undefined
    };

    if (failed.length > 0) {
      response.warning = `Failed to share with ${failed.length} student(s)`;
    }

    res.json(response);

  } catch (error) {
    console.error('❌ Error sharing quiz:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to share quiz',
      error: error.message
    });
  }
});

// Send browser quiz link via email (for iPhone / web users) — SEPARATE from Android share
router.post('/send-web-links', protect, async (req, res) => {
  try {
    const { quizId, studentEmails } = req.body;

    if (!quizId || !studentEmails || studentEmails.length === 0) {
      return res.status(400).json({ success: false, message: 'quizId and studentEmails are required' });
    }

    const quiz = await Quiz.findOne({ _id: quizId, userId: req.user._id });
    if (!quiz) {
      return res.status(404).json({ success: false, message: 'Quiz not found or unauthorized' });
    }

    // Respond immediately — emails fire in the background
    res.json({
      success: true,
      message: `Sending web quiz links to ${studentEmails.length} student(s) via email...`,
      emailQueued: studentEmails.length
    });

    // 📧 BULK EMAIL — parallel fire-and-forget
    const clientUrl = process.env.CLIENT_URL || 'http://localhost:5173';
    const teacherName = req.user?.name || req.user?.email || 'Your Teacher';

    const emailPromises = studentEmails.map(async (email) => {
      const normalizedEmail = email.toLowerCase().trim();
      const token = Buffer.from(`${normalizedEmail}||${quiz._id}`).toString('base64');
      const uniqueLink = `${clientUrl}/quiz/secure/attempt/${token}`;

      return emailService.sendQuizInvitation(
        normalizedEmail,
        quiz.title,
        uniqueLink,
        teacherName
      );
    });

    Promise.allSettled(emailPromises).then((results) => {
      const sent = results.filter(r => r.status === 'fulfilled').length;
      const failed = results.filter(r => r.status === 'rejected');
      console.log(`📧 Web link email complete: ${sent}/${studentEmails.length} sent.`);
      failed.forEach((r, i) => {
        console.error(`❌ Email failed for ${studentEmails[i]}: ${r.reason?.message}`);
      });
    });

  } catch (error) {
    console.error('❌ Error sending web links:', error);
    // Response already sent above, so we can only log
  }
});

// Get shared quizzes for a specific student
router.get('/student/shared', async (req, res) => {
  try {
    const { email } = req.query;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: 'Email is required'
      });
    }

    const normalizedEmail = email.toLowerCase();

    // Find quizzes shared with this student
    const sharedQuizzes = await Quiz.find({
      sharedWith: normalizedEmail
    })
      .select('title description numQuestions totalMarks duration difficulty questionType createdAt createdBy isScheduled startDate startTime endDate endTime timezone')
      .sort('-createdAt');

    res.json({
      success: true,
      count: sharedQuizzes.length,
      quizzes: sharedQuizzes
    });

  } catch (error) {
    console.error('❌ Error fetching shared quizzes:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch shared quizzes',
      error: error.message
    });
  }
});

// Get results
router.get('/:id/results', protect, async (req, res) => {
  try {
    const QuizAttempt = require('../models/QuizAttempt');
    const quiz = await Quiz.findOne({
      _id: req.params.id,
      userId: req.user._id
    });

    if (!quiz) {
      return res.status(404).json({
        success: false,
        message: 'Quiz not found'
      });
    }

    // Invalidate RAM cache
    quizCache.del(req.params.id);

    const attempts = await QuizAttempt.find({
      quizId: req.params.id,
      teacherId: req.user._id
    }).sort('-submittedAt');

    res.json({
      success: true,
      quiz: {
        id: quiz._id,
        title: quiz.title,
        description: quiz.description,
        numQuestions: quiz.questions.length,
        totalMarks: quiz.totalMarks
      },
      attempts
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
});

// Download results
router.get('/:id/results/download', protect, async (req, res) => {
  try {
    const QuizAttempt = require('../models/QuizAttempt');
    const excelService = require('../services/excelService');
    const quiz = await Quiz.findOne({
      _id: req.params.id,
      userId: req.user._id
    });

    if (!quiz) {
      return res.status(404).json({
        success: false,
        message: 'Quiz not found'
      });
    }

    // Invalidate RAM cache
    quizCache.del(req.params.id);

    const attempts = await QuizAttempt.find({
      quizId: req.params.id,
      teacherId: req.user._id,
      status: { $in: ['submitted', 'graded', 'blocked'] }
    }).sort('-submittedAt');

    if (attempts.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'No attempts found'
      });
    }

    const detailed = req.query.detailed === 'true';
    const excelBuffer = detailed
      ? excelService.generateDetailedQuizResultsExcel(quiz.title, quiz, attempts)
      : excelService.generateQuizResultsExcel(quiz.title, attempts);

    const filename = `${quiz.title.replace(/[^a-z0-9]/gi, '_')}_results.xlsx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(excelBuffer);
  } catch (error) {
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
});

// Delete an individual attempt
router.delete('/attempts/:id', protect, async (req, res) => {
  try {
    const QuizAttempt = require('../models/QuizAttempt');
    const attempt = await QuizAttempt.findOneAndDelete({
      _id: req.params.id,
      teacherId: req.user._id
    });

    if (!attempt) {
      return res.status(404).json({
        success: false,
        message: 'Attempt not found or unauthorized'
      });
    }

    if (attempt.quizId) {
      quizCache.del(attempt.quizId.toString());
    }

    res.json({
      success: true,
      message: 'Attempt deleted successfully'
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
});

// 🔄 Reset Quiz Attempt for a Student (Allow Retake / Reset Marks & Unblock)
router.post('/:id/attempt/:attemptId/reset', protect, async (req, res) => {
  try {
    const QuizAttempt = require('../models/QuizAttempt');
    const { id: quizId, attemptId } = req.params;

    const quiz = await Quiz.findOne({
      _id: quizId,
      userId: req.user._id
    });

    if (!quiz) {
      return res.status(404).json({
        success: false,
        message: 'Quiz not found or unauthorized'
      });
    }

    // Find and delete the attempt so the student starts completely fresh
    const attempt = await QuizAttempt.findOneAndDelete({
      _id: attemptId,
      quizId: quizId,
      teacherId: req.user._id
    });

    if (!attempt) {
      return res.status(404).json({
        success: false,
        message: 'Student attempt record not found'
      });
    }

    // Also clean up any duplicate attempts for this same student on this quiz
    const dupConditions = [];
    if (attempt.studentRollNo && attempt.studentRollNo.trim()) {
      dupConditions.push({ studentRollNo: attempt.studentRollNo.trim() });
      dupConditions.push({ studentUSN: attempt.studentRollNo.trim().toUpperCase() });
    }
    if (attempt.studentUSN && attempt.studentUSN.trim()) {
      dupConditions.push({ studentUSN: attempt.studentUSN.trim().toUpperCase() });
      dupConditions.push({ studentRollNo: attempt.studentUSN.trim().toUpperCase() });
    }
    if (attempt.studentEmail && attempt.studentEmail.trim() && !attempt.studentEmail.endsWith('@public.quiz')) {
      dupConditions.push({ studentEmail: attempt.studentEmail.trim().toLowerCase() });
    }
    if (dupConditions.length > 0) {
      await QuizAttempt.deleteMany({
        quizId: quizId,
        teacherId: req.user._id,
        $or: dupConditions
      });
    }

    // Invalidate quiz RAM cache so fresh start is immediate
    quizCache.del(quizId);

    console.log(`✅ Attempt ${attemptId} reset for student ${attempt.studentEmail} by teacher ${req.user.email}`);

    res.json({
      success: true,
      message: `Attempt reset for ${attempt.studentName} (${attempt.studentUSN || attempt.studentEmail}). Marks cleared and quiz unlocked for retake.`
    });
  } catch (error) {
    console.error('Error resetting quiz attempt:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to reset quiz attempt'
    });
  }
});

// 🧮 Re-grade all pending ('started'/'in-progress') AND already-submitted/graded attempts with saved answers
router.post('/:id/regrade-started', protect, async (req, res) => {
  try {
    const QuizAttempt = require('../models/QuizAttempt');
    const gradingService = require('../services/gradingService');
    const { id: quizId } = req.params;

    const quiz = await Quiz.findOne({ _id: quizId, userId: req.user._id });
    if (!quiz) {
      return res.status(404).json({ success: false, message: 'Quiz not found or unauthorized' });
    }

    const targetAttempts = await QuizAttempt.find({
      quizId: quiz._id,
      teacherId: req.user._id,
      status: { $in: ['started', 'in-progress', 'submitted', 'graded'] }
    });

    let gradedCount = 0;
    for (const attempt of targetAttempts) {
      const savedList = Array.isArray(attempt.answers) ? attempt.answers : [];
      const hasAnyAnswer = savedList.some(a => String(a?.studentAnswer || '').trim() !== '');
      if (!hasAnyAnswer) continue;

      const ansArray = (quiz.questions || []).map((q, idx) => {
        const qId = (q.id || q._id)?.toString();
        const byId = savedList.find(a =>
          (qId && a?.questionId === qId) || a?.questionId === `q_${idx}`
        );
        return (byId ? byId.studentAnswer : savedList[idx]?.studentAnswer) || '';
      });

      const grading = await gradingService.gradeQuizAttempt(quiz.questions || [], ansArray);

      attempt.answers = grading.gradedAnswers;
      attempt.totalMarks = grading.totalMarks;
      attempt.maxMarks = grading.maxMarks;
      attempt.percentage = grading.percentage;
      attempt.status = 'graded';
      attempt.gradedAt = new Date();
      if (!attempt.submittedAt) attempt.submittedAt = new Date();
      await attempt.save();
      gradedCount++;
    }

    quizCache.del(quizId);

    res.json({
      success: true,
      gradedCount,
      message: gradedCount > 0
        ? `Successfully calculated marks for ${gradedCount} student(s)!`
        : 'No attempts with saved answers found.'
    });
  } catch (error) {
    console.error('Error regrading attempts:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to calculate marks'
    });
  }
});

module.exports = router;