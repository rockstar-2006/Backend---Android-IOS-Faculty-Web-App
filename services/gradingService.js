const { GoogleGenerativeAI } = require('@google/generative-ai');

class GradingService {
  constructor() {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      console.warn('GEMINI_API_KEY not set. Auto-grading will not work.');
    }
    this.genAI = apiKey ? new GoogleGenerativeAI(apiKey) : null;
  }

  async gradeQuizAttempt(questions, studentAnswers) {
    const gradedAnswers = [];
    let totalMarks = 0;
    const maxMarks = questions.reduce((sum, q) => sum + (Number(q.marks) || 1), 0);

    for (let i = 0; i < questions.length; i++) {
      const question = questions[i];
      const studentAnswer = Array.isArray(studentAnswers) ? studentAnswers[i] : '';
      const rawOptions = Array.isArray(question.options) ? question.options : [];
      const normalizedOptions = rawOptions.map(o =>
        typeof o === 'object' && o !== null ? String(o.text || '') : String(o || '')
      );
      const correctOptionObj = rawOptions.find(o => o && typeof o === 'object' && o.isCorrect);
      const expectedAnswer = question.answer || question.correctAnswer || (correctOptionObj ? String(correctOptionObj.text || '') : '');
      const qMarks = Number(question.marks) || 1;
      const qType = String(
        question.type || (normalizedOptions.length > 0 ? 'mcq' : 'short-answer')
      ).toLowerCase();

      const gradedAnswer = {
        questionId: question.id || question._id?.toString() || `q_${i}`,
        question: question.question,
        type: qType === 'short-answer' ? 'short-answer' : 'mcq',
        options: normalizedOptions,
        studentAnswer: studentAnswer || '',
        correctAnswer: expectedAnswer,
        explanation: question.explanation || '',
        imageUrl: question.imageUrl || ''
      };

      if (qType === 'mcq' || qType === 'truefalse' || qType === 'true-false' || qType === 'multiple-choice') {
        const isCorrect = this.isMCQAnswerCorrect(studentAnswer, expectedAnswer, normalizedOptions);
        gradedAnswer.isCorrect = isCorrect;
        gradedAnswer.marks = isCorrect ? qMarks : 0;
        totalMarks += gradedAnswer.marks;
      } else {
        // Short answer: use Gemini if configured, otherwise fallback similarity
        if (!this.genAI) {
          const sClean = String(studentAnswer || '').trim().toLowerCase();
          const cClean = String(expectedAnswer || '').trim().toLowerCase();
          if (!sClean) {
            gradedAnswer.isCorrect = false;
            gradedAnswer.marks = 0;
            gradedAnswer.explanation = 'No answer provided.';
          } else {
            const similarity = this.calculateSimilarity(cClean, sClean);
            if (similarity >= 0.7) {
              gradedAnswer.isCorrect = true;
              gradedAnswer.marks = qMarks;
              gradedAnswer.explanation = 'Answer matches expected response.';
            } else if (similarity >= 0.4) {
              gradedAnswer.isCorrect = false;
              gradedAnswer.marks = Math.round((qMarks * 0.5) * 100) / 100;
              gradedAnswer.explanation = 'Partially correct answer.';
            } else {
              gradedAnswer.isCorrect = false;
              gradedAnswer.marks = 0;
              gradedAnswer.explanation = 'Answer does not match expected response.';
            }
          }
          totalMarks += gradedAnswer.marks;
        } else {
          try {
            const grading = await this.gradeShortAnswer(
              question.question,
              expectedAnswer,
              studentAnswer
            );
            gradedAnswer.isCorrect = grading.isCorrect;
            gradedAnswer.marks = grading.marks * qMarks;
            gradedAnswer.explanation = grading.feedback;
            totalMarks += gradedAnswer.marks;
          } catch (error) {
            console.error('Error grading short answer:', error);
            gradedAnswer.isCorrect = false;
            gradedAnswer.marks = 0;
            gradedAnswer.explanation = 'Error in auto-grading. Manual review needed.';
          }
        }
      }

      gradedAnswers.push(gradedAnswer);
    }

    const percentage = maxMarks > 0 ? (totalMarks / maxMarks) * 100 : 0;

    return {
      gradedAnswers,
      totalMarks,
      maxMarks,
      percentage: Math.round(percentage * 100) / 100
    };
  }

  isMCQAnswerCorrect(studentAnswer, correctAnswer, options = []) {
    const sRaw = String(studentAnswer || '').trim();
    const cRaw = String(correctAnswer || '').trim();
    if (!sRaw || !cRaw) return false;

    const sNorm = sRaw.toUpperCase();
    const cNorm = cRaw.toUpperCase();
    if (sNorm === cNorm) return true;

    const stripPrefix = (val) => val.replace(/^[A-D][\)\.\:\-]\s*/i, '').trim().toUpperCase();
    if (stripPrefix(sNorm) && stripPrefix(sNorm) === stripPrefix(cNorm)) return true;

    const extractLetter = (val) => {
      const m = val.match(/^(?:OPTION\s*)?([A-D])(?:\s*$|\s*[\)\.\:\—\–\-])/i);
      return m ? m[1].toUpperCase() : null;
    };

    const sLetter = extractLetter(sNorm);
    const cLetter = extractLetter(cNorm);
    const letterToIndex = { A: 0, B: 1, C: 2, D: 3 };

    if (sLetter && cLetter && sLetter === cLetter) return true;

    if (Array.isArray(options) && options.length > 0) {
      if (cLetter && letterToIndex[cLetter] !== undefined) {
        const optText = String(options[letterToIndex[cLetter]] || '').trim().toUpperCase();
        if (optText && (sNorm === optText || stripPrefix(sNorm) === stripPrefix(optText))) {
          return true;
        }
      }
      if (sLetter && letterToIndex[sLetter] !== undefined) {
        const optText = String(options[letterToIndex[sLetter]] || '').trim().toUpperCase();
        if (optText && (cNorm === optText || stripPrefix(cNorm) === stripPrefix(optText))) {
          return true;
        }
      }
    }

    return false;
  }

  async gradeShortAnswer(question, correctAnswer, studentAnswer) {
    if (!studentAnswer || studentAnswer.trim() === '') {
      return {
        isCorrect: false,
        marks: 0,
        feedback: 'No answer provided.'
      };
    }

    const model = this.genAI.getGenerativeModel({ model: 'gemini-1.5-flash' });

    const prompt = `You are an expert teacher grading a student's answer. Be fair and objective.

QUESTION: ${question}

EXPECTED ANSWER (Model Answer): ${correctAnswer}

STUDENT'S ANSWER: ${studentAnswer}

Evaluate the student's answer and provide:
1. Whether the answer is correct (true/false) - Be lenient if key concepts are present
2. Marks (0 to 1, can be 0.5 for partial credit)
3. Brief feedback

Respond ONLY with valid JSON in this exact format:
{
  "isCorrect": true or false,
  "marks": 0, 0.5, or 1,
  "feedback": "Brief feedback explaining the marks"
}`;

    try {
      const result = await model.generateContent(prompt);
      const response = await result.response;
      let responseText = response.text().trim();

      // Clean up response
      if (responseText.startsWith('```json')) {
        responseText = responseText.replace(/```json\n?/, '').replace(/\n?```$/, '');
      } else if (responseText.startsWith('```')) {
        responseText = responseText.replace(/```\n?/, '').replace(/\n?```$/, '');
      }

      const grading = JSON.parse(responseText);

      // Validate response
      if (typeof grading.isCorrect !== 'boolean' ||
        typeof grading.marks !== 'number' ||
        !grading.feedback) {
        throw new Error('Invalid grading format');
      }

      // Ensure marks are in valid range
      grading.marks = Math.max(0, Math.min(1, grading.marks));

      return grading;
    } catch (error) {
      console.error('Gemini grading error:', error);
      // Fallback: simple string matching
      const similarity = this.calculateSimilarity(
        correctAnswer.toLowerCase(),
        studentAnswer.toLowerCase()
      );

      if (similarity > 0.7) {
        return { isCorrect: true, marks: 1, feedback: 'Answer matches expected response.' };
      } else if (similarity > 0.4) {
        return { isCorrect: false, marks: 0.5, feedback: 'Partially correct answer.' };
      } else {
        return { isCorrect: false, marks: 0, feedback: 'Answer does not match expected response.' };
      }
    }
  }

  normalizeMCQAnswer(answer) {
    if (!answer) return '';
    const text = answer.trim().toUpperCase();

    // Improved regex: match A-D ONLY if it's the whole string,
    // or if it's followed by a separator like '.', ')', '-', etc.
    const match = text.match(/^([A-D])(?:$|[\s\.\)\-].*)/);

    // If it matches a letter shorthand, return just the letter
    if (match) {
      const letter = match[1];
      // Double check: if the original text is longer than 2-3 chars, 
      // it's likely actually full text that happens to start with a letter.
      // E.g. "Database" should NOT match "D".
      if (text.length <= 3 || /^[A-D][\.\)\-\s]/.test(text)) {
        return letter;
      }
    }

    return text;
  }

  calculateSimilarity(str1, str2) {
    const longer = str1.length > str2.length ? str1 : str2;
    const shorter = str1.length > str2.length ? str2 : str1;

    if (longer.length === 0) return 1.0;

    const editDistance = this.levenshteinDistance(longer, shorter);
    return (longer.length - editDistance) / longer.length;
  }

  levenshteinDistance(str1, str2) {
    const matrix = [];

    for (let i = 0; i <= str2.length; i++) {
      matrix[i] = [i];
    }

    for (let j = 0; j <= str1.length; j++) {
      matrix[0][j] = j;
    }

    for (let i = 1; i <= str2.length; i++) {
      for (let j = 1; j <= str1.length; j++) {
        if (str2.charAt(i - 1) === str1.charAt(j - 1)) {
          matrix[i][j] = matrix[i - 1][j - 1];
        } else {
          matrix[i][j] = Math.min(
            matrix[i - 1][j - 1] + 1,
            matrix[i][j - 1] + 1,
            matrix[i - 1][j] + 1
          );
        }
      }
    }

    return matrix[str2.length][str1.length];
  }
}

module.exports = new GradingService();
