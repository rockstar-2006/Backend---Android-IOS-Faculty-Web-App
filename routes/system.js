const express = require('express');
const router = express.Router();

// Hardcoded for now, but you can move this to .env or a Database
const APP_VERSION = {
    version: process.env.APP_LATEST_VERSION || '1.2.0',
    url: process.env.APP_UPDATE_URL || 'https://nammaquiz.vercel.app/downloads/faculty-quest.apk',
    mandatory: process.env.APP_UPDATE_MANDATORY === 'true',
    releaseNotes: process.env.APP_RELEASE_NOTES || 'Per-Question Timer, Bookmarks collection timer, MCQ answer review, and grading improvements.'
};

// Check for updates
router.get('/check', (req, res) => {
    res.json(APP_VERSION);
});

module.exports = router;
