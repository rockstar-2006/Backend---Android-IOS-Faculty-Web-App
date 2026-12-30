const express = require('express');
const router = express.Router();

// Hardcoded for now, but you can move this to .env or a Database
const APP_VERSION = {
    version: '2.0.3', // Update this number when you want to trigger an update
    url: 'https://faculty-quest.vercel.app/update.zip', // URL to the zipped dist folder or APK
    mandatory: false,
    releaseNotes: 'v2.0.3: Per-Question Timer, Bookmarks Collection Timer, MCQ Answer Review & Grading Fixes.'
};

// Check for updates
router.get('/check', (req, res) => {
    res.json(APP_VERSION);
});

module.exports = router;
