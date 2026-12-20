// Re-export the shared receipt check from email-headers.ts so structured mail,
// sender warnings, BIMI logos, and invitations all enforce the exact same rule.
export { authenticationResultsOnReceipt } from '../email-headers';
