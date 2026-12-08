/** Kept in step with package.json; a test fails when the two disagree. */
export const VERSION = '0.1.0';

export const REPO_URL = 'https://github.com/312-dev/subsonic-discover';

/** Sent on every outbound request. Identifies the software, never the person running it. */
export const USER_AGENT = `subsonic-discover/${VERSION} (+${REPO_URL})`;
