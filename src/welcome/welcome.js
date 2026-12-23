'use strict';
// Welcome/guide page: static content, no storage writes, no network.
// Exists as its own page so onboarding can grow without bloating the popup.
document.documentElement.lang = (navigator.language || 'en').slice(0, 2);
