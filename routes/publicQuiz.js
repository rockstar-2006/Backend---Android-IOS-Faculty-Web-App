const express = require('express');
const crypto = require('crypto');
const Quiz = require('../models/Quiz');
const QuizAttempt = require('../models/QuizAttempt');
const gradingService = require('../services/gradingService');

const router = express.Router();

function generateShortCode() {
  const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

async function findQuizByIdOrCode(identifier) {
  if (!identifier) return null;
  const clean = String(identifier).trim();
  if (clean.match(/^[0-9a-fA-F]{24}$/)) {
    const byId = await Quiz.findById(clean);
    if (byId) return byId;
  }
  return await Quiz.findOne({ shortCode: clean.toUpperCase() });
}

/**
 * 🌐 1. Fetch Public Quiz Information & Registration Form Config
 * Security: NEVER returns questions, answers, or explanations.
 */
router.get('/:quizId/info', async (req, res) => {
  try {
    const { quizId } = req.params;

    if (!quizId) {
      return res.status(400).json({ success: false, message: 'Invalid examination link' });
    }

    const quiz = await findQuizByIdOrCode(quizId);
    if (!quiz) {
      return res.status(404).json({ success: false, message: 'Assessment quiz not found' });
    }

    if (!quiz.shortCode) {
      quiz.shortCode = generateShortCode();
      await quiz.save().catch(() => {});
    }

    if (quiz.isPublicLinkEnabled === false) {
      return res.status(403).json({
        success: false,
        message: 'Public web access is currently disabled for this assessment by the instructor.'
      });
    }

    if (typeof quiz.isAccessible === 'function') {
      const access = quiz.isAccessible();
      if (!access.accessible) {
        return res.status(403).json({
          success: false,
          message: access.message || 'This quiz is not currently accessible.'
        });
      }
    }

    const defaultConfig = {
      requireName: true,
      nameLabel: 'Full Name',
      requireRollNo: true,
      rollNoLabel: 'Roll Number / USN / Reg No',
      requireAcademicLevel: true,
      academicLevelLabel: 'Class / Academic Level',
      academicLevels: [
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
      ],
      requireSection: false,
      sectionLabel: 'Section / Division',
      requireBranch: false,
      branchLabel: 'Stream / Branch / Department',
      requireEmail: false,
      requirePhone: false,
      allowInstantResults: true
    };

    const config = Object.assign({}, defaultConfig, quiz.publicRegistrationConfig || {});

    res.json({
      success: true,
      quiz: {
        id: quiz._id,
        shortCode: quiz.shortCode,
        title: quiz.title,
        description: quiz.description,
        duration: quiz.duration || 30,
        timerMode: quiz.timerMode || 'overall',
        perQuestionDuration: quiz.perQuestionDuration || 60,
        numQuestions: quiz.questions?.length || 0,
        totalMarks: quiz.totalMarks || (quiz.questions?.length || 0),
        difficulty: quiz.difficulty || 'medium',
        isScheduled: quiz.isScheduled || false,
        startDate: quiz.startDate,
        endDate: quiz.endDate,
        passingGrade: quiz.passingGrade || 40,
        createdBy: quiz.createdBy
      },
      registrationConfig: config
    });
  } catch (error) {
    console.error('Error fetching public quiz info:', error);
    res.status(500).json({ success: false, message: 'Server error loading quiz' });
  }
});

/**
 * 🔒 2. Start Public Quiz Attempt
 * Prevents duplicate candidate attempts:
 * - Blocks if already submitted/graded/blocked (until faculty clicks Reset / Allow Retake)
 * - Resumes if an active 'started'/'in-progress' attempt already exists for the same Roll No / Name
 */
router.post('/:quizId/start', async (req, res) => {
  try {
    const { quizId } = req.params;
    const {
      studentName,
      studentRollNo,
      academicLevel,
      studentBranch,
      studentSection,
      studentEmail,
      studentPhone,
      customFieldsData
    } = req.body;

    if (!quizId) {
      return res.status(400).json({ success: false, message: 'Invalid quiz ID' });
    }

    const quiz = await findQuizByIdOrCode(quizId);
    if (!quiz) {
      return res.status(404).json({ success: false, message: 'Quiz not found' });
    }

    if (quiz.isPublicLinkEnabled === false) {
      return res.status(403).json({ success: false, message: 'Public examination access is currently closed.' });
    }

    const config = quiz.publicRegistrationConfig || {};

    if (config.requireName !== false && (!studentName || !studentName.trim())) {
      return res.status(400).json({ success: false, message: 'Student Name is required' });
    }
    if (config.requireRollNo && (!studentRollNo || !studentRollNo.trim())) {
      return res.status(400).json({ success: false, message: `${config.rollNoLabel || 'Roll Number'} is required` });
    }
    if (config.requireAcademicLevel && (!academicLevel || !academicLevel.trim())) {
      return res.status(400).json({ success: false, message: `${config.academicLevelLabel || 'Academic Level'} is required` });
    }
    if (config.requireBranch && (!studentBranch || !studentBranch.trim())) {
      return res.status(400).json({ success: false, message: `${config.branchLabel || 'Branch'} is required` });
    }
    if (config.requireSection && (!studentSection || !studentSection.trim())) {
      return res.status(400).json({ success: false, message: `${config.sectionLabel || 'Section'} is required` });
    }
    if (config.requireEmail && (!studentEmail || !studentEmail.trim())) {
      return res.status(400).json({ success: false, message: 'Email address is required' });
    }

    const cleanRollNo = (studentRollNo || '').trim().toUpperCase();
    const cleanName = (studentName || 'Student').trim();
    const cleanEmail = (studentEmail || '').trim().toLowerCase();

    // Build identity filter to prevent duplicate candidate records
    const identityFilter = [];
    if (cleanRollNo) {
      identityFilter.push({ studentRollNo: cleanRollNo }, { studentUSN: cleanRollNo });
    } else if (cleanEmail) {
      identityFilter.push({ studentEmail: cleanEmail });
    } else if (cleanName) {
      identityFilter.push({ studentName: new RegExp(`^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });
    }

    let existingAttempt = null;
    if (identityFilter.length > 0) {
      existingAttempt = await QuizAttempt.findOne({
        quizId: quiz._id,
        $or: identityFilter
      }).sort('-createdAt');
    }

    if (existingAttempt && ['submitted', 'graded', 'blocked'].includes(existingAttempt.status)) {
      return res.status(400).json({
        success: false,
        alreadySubmitted: true,
        message: `An examination attempt already exists for ${cleanRollNo || cleanName}. Multiple attempts are prohibited unless your instructor resets your attempt.`
      });
    }

    const sanitizedQuestions = (quiz.questions || []).map((q, idx) => ({
      id: q.id || q._id?.toString() || `q_${idx}`,
      type: q.type || 'mcq',
      question: q.question || q.text || '',
      options: (q.options || []).map(o => typeof o === 'object' && o !== null ? (o.text || '') : String(o)),
      marks: q.marks || 1,
      imageUrl: q.imageUrl || '',
      difficulty: q.difficulty || 'medium',
      timeLimit: q.timeLimit || null
    }));

    let attempt = existingAttempt;
    let savedAnswers = [];

    if (attempt && ['started', 'in-progress'].includes(attempt.status)) {
      // Resume existing active attempt instead of creating a duplicate candidate
      attempt.studentName = cleanName;
      if (academicLevel) attempt.academicLevel = academicLevel.trim();
      if (studentBranch) attempt.studentBranch = studentBranch.trim();
      if (studentSection) attempt.studentSection = studentSection.trim().toUpperCase();
      await attempt.save();

      if (Array.isArray(attempt.answers) && attempt.answers.length > 0) {
        savedAnswers = sanitizedQuestions.map((_, idx) => attempt.answers[idx]?.studentAnswer || '');
      }
    } else {
      const fallbackEmail = cleanEmail
        ? cleanEmail
        : `${cleanRollNo || cleanName.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()}_${Date.now()}@public.quiz`;

      const uniqueToken = crypto.randomBytes(16).toString('hex');

      attempt = await QuizAttempt.create({
        quizId: quiz._id,
        teacherId: quiz.userId,
        studentName: cleanName,
        studentUSN: cleanRollNo,
        studentRollNo: cleanRollNo,
        academicLevel: (academicLevel || '').trim(),
        studentBranch: (studentBranch || '').trim(),
        studentSection: (studentSection || '').trim().toUpperCase(),
        studentEmail: fallbackEmail,
        studentPhone: (studentPhone || '').trim(),
        isPublicAttempt: true,
        customFieldsData: customFieldsData || {},
        uniqueToken: uniqueToken,
        duration: quiz.duration || 30,
        status: 'started',
        startedAt: new Date(),
        maxMarks: quiz.totalMarks || (quiz.questions?.length || 0),
        answers: []
      });
    }

    res.json({
      success: true,
      attemptId: attempt._id,
      token: attempt.uniqueToken,
      duration: quiz.duration || 30,
      timerMode: quiz.timerMode || 'overall',
      perQuestionDuration: quiz.perQuestionDuration || 60,
      totalQuestions: sanitizedQuestions.length,
      questions: sanitizedQuestions,
      savedAnswers
    });
  } catch (error) {
    console.error('Error starting public quiz attempt:', error);
    res.status(500).json({ success: false, message: error.message || 'Failed to initialize examination session' });
  }
});

/**
 * 💾 3. Save In-Progress Answers (Auto-Save Debounce)
 */
router.post('/save-progress', async (req, res) => {
  try {
    const { attemptId, answers } = req.body;
    if (!attemptId || !Array.isArray(answers)) {
      return res.status(400).json({ success: false, message: 'Invalid progress payload' });
    }

    const attempt = await QuizAttempt.findById(attemptId);
    if (!attempt || !['started', 'in-progress'].includes(attempt.status)) {
      return res.status(200).json({ success: false, message: 'Attempt no longer active' });
    }

    attempt.answers = answers.map((ans, idx) => ({
      questionId: `q_${idx}`,
      studentAnswer: String(ans || '')
    }));

    await attempt.save();
    res.json({ success: true, message: 'Progress saved' });
  } catch (error) {
    console.error('Error saving public quiz progress:', error);
    res.status(500).json({ success: false, message: 'Auto-save failed' });
  }
});

/**
 * 🚨 4. Log Proctoring Violation
 */
router.post('/log-violation', async (req, res) => {
  try {
    const { attemptId, violationType = 'focus-loss', reason = 'Proctoring violation detected' } = req.body;
    if (!attemptId) {
      return res.status(400).json({ success: false, message: 'attemptId is required' });
    }

    const attempt = await QuizAttempt.findById(attemptId);
    if (!attempt) {
      return res.status(404).json({ success: false, message: 'Attempt not found' });
    }

    attempt.violations.push({
      violationType,
      reason,
      timestamp: new Date(),
      severity: (attempt.violationCount || 0) >= 2 ? 'critical' : 'warning'
    });
    attempt.violationCount = (attempt.violationCount || 0) + 1;
    attempt.lastViolationAt = new Date();

    const blocked = attempt.violationCount >= 3;
    if (blocked) {
      attempt.status = 'blocked';
      attempt.violationReason = reason;
    }

    await attempt.save();
    res.json({ success: true, violationCount: attempt.violationCount, blocked });
  } catch (error) {
    console.error('Error logging public quiz violation:', error);
    res.status(500).json({ success: false, message: 'Failed to log violation' });
  }
});

/**
 * ✅ 5. Submit & Grade Public Quiz Attempt
 */
router.post('/submit', async (req, res) => {
  try {
    const { attemptId, answers, isAutoSubmit = false, reason = '' } = req.body;
    if (!attemptId) {
      return res.status(400).json({ success: false, message: 'attemptId is required' });
    }

    const attempt = await QuizAttempt.findById(attemptId).populate('quizId');
    if (!attempt) {
      return res.status(404).json({ success: false, message: 'Examination attempt not found' });
    }

    const quiz = attempt.quizId;
    if (!quiz) {
      return res.status(404).json({ success: false, message: 'Associated quiz could not be resolved' });
    }

    const allowInstantResults = quiz.publicRegistrationConfig?.allowInstantResults !== false;

    // Idempotent return if already graded/submitted
    if (['submitted', 'graded'].includes(attempt.status)) {
      return res.json({
        success: true,
        message: 'Examination already submitted',
        isBlocked: false,
        results: allowInstantResults ? {
          score: attempt.totalMarks,
          totalMarks: attempt.totalMarks,
          maxMarks: attempt.maxMarks,
          percentage: attempt.percentage,
          passingGrade: quiz.passingGrade || 40,
          passed: (attempt.percentage || 0) >= (quiz.passingGrade || 40),
          timeSpent: attempt.timeSpent,
          studentName: attempt.studentName,
          studentRollNo: attempt.studentRollNo,
          academicLevel: attempt.academicLevel,
          detailedResults: (attempt.answers || []).map(a => ({
            question: a.question,
            type: a.type,
            options: a.options || [],
            studentAnswer: a.studentAnswer || '',
            correctAnswer: a.correctAnswer || '',
            isCorrect: Boolean(a.isCorrect),
            marks: a.marks || 0,
            explanation: a.explanation || ''
          }))
        } : {
          message: 'Your answers have been recorded. Grades will be released by your instructor.',
          studentName: attempt.studentName,
          submittedAt: attempt.submittedAt
        }
      });
    }

    // Use provided answers or fall back to auto-saved answers if empty
    let finalAnswers = Array.isArray(answers) ? answers : [];
    const hasAnyProvided = finalAnswers.some(a => String(a || '').trim() !== '');
    if (!hasAnyProvided && Array.isArray(attempt.answers) && attempt.answers.length > 0) {
      finalAnswers = attempt.answers.map(a => a.studentAnswer || '');
    }

    const grading = await gradingService.gradeQuizAttempt(
      quiz.questions || [],
      finalAnswers
    );

    const normalizedReason = typeof reason === 'string' ? reason.trim() : '';
    const isViolationBlock = Boolean(
      normalizedReason &&
      normalizedReason.toLowerCase() !== 'student normal submission' &&
      normalizedReason.toLowerCase() !== 'normal submission'
    );

    attempt.answers = grading.gradedAnswers;
    attempt.totalMarks = grading.totalMarks;
    attempt.maxMarks = grading.maxMarks;
    attempt.percentage = grading.percentage;
    attempt.status = isViolationBlock ? 'blocked' : 'graded';
    attempt.violationReason = isViolationBlock ? normalizedReason : undefined;
    attempt.isAutoSubmit = isAutoSubmit;
    attempt.submittedAt = new Date();
    attempt.gradedAt = new Date();
    attempt.timeSpent = Math.floor((new Date() - attempt.startedAt) / 1000);

    await attempt.save();

    res.json({
      success: true,
      message: isViolationBlock ? 'Examination locked due to security strikes' : 'Examination submitted successfully',
      isBlocked: isViolationBlock,
      blockReason: isViolationBlock ? normalizedReason : '',
      results: allowInstantResults ? {
        score: grading.totalMarks,
        totalMarks: grading.totalMarks,
        maxMarks: grading.maxMarks,
        percentage: grading.percentage,
        passingGrade: quiz.passingGrade || 40,
        passed: grading.percentage >= (quiz.passingGrade || 40),
        timeSpent: attempt.timeSpent,
        studentName: attempt.studentName,
        studentRollNo: attempt.studentRollNo,
        academicLevel: attempt.academicLevel,
        detailedResults: grading.gradedAnswers.map(a => ({
          question: a.question,
          type: a.type,
          options: a.options || [],
          studentAnswer: a.studentAnswer || '',
          correctAnswer: a.correctAnswer || '',
          isCorrect: Boolean(a.isCorrect),
          marks: a.marks || 0,
          explanation: a.explanation || ''
        }))
      } : {
        message: 'Your answers have been recorded. Grades will be released by your instructor.',
        studentName: attempt.studentName,
        submittedAt: attempt.submittedAt
      }
    });
  } catch (error) {
    console.error('Error submitting public quiz attempt:', error);
    res.status(500).json({ success: false, message: error.message || 'Submission processing failed' });
  }
});

module.exports = router;
