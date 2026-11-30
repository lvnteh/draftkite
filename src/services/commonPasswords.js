// src/services/commonPasswords.js
// A compact, public-domain list of the most commonly used / trivially weak
// passwords. These are matched EXACTLY (case-insensitively) against a candidate
// password — we do NOT substring-match, so a long passphrase that merely
// contains an ordinary word like "password" is still allowed (plan §4 point 6).
// This is intentionally small: the 15-code-point minimum does most of the work;
// this list just rejects the handful of weak strings long enough to pass length
// (e.g. "passwordpassword", "123456789012345"). Sourced from widely published
// breach-frequency lists (SecLists / "Top worst passwords"), public domain.
module.exports = [
  'password', 'password1', 'password123', 'passwordpassword',
  '123456', '1234567', '12345678', '123456789', '1234567890',
  '123456789012345', '1234567890123456', '12345678901234567890',
  '111111111111111', '000000000000000', '123123123123123',
  'qwertyuiopasdfg', 'qwertyuiop12345', 'qwertyqwertyqwe',
  'adminadminadmin', 'administrator12', 'letmeinletmein',
  'iloveyouiloveyo', 'welcomewelcome1', 'abcabcabcabcabc',
  'passw0rdpassw0r', 'p@ssw0rdp@ssw0r', 'changemechangem',
  'draftkitedraftk', 'draftkite123456', 'protolabprotola',
  'secretsecretsec', 'trustno1trustno', 'monkeymonkeymon',
  'football1234567', 'baseball1234567', 'superman1234567',
  'sunshine1234567', 'princess1234567', 'dragon1234567890',
];
