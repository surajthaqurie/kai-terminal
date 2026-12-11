/**
 * Synthetic secrets for the Phase 1 Stage 3 security tests. None of these is a real
 * credential. Each is assembled at runtime from pieces, so the test sources do not
 * themselves contain a token shape that the indexer (or a secret scanner) would flag.
 */
export const FAKE = {
  aws: "AKIA" + "Q7RZ2M4K9WXT3VBN",
  github: "ghp" + "_" + "R8m2Kq7Zt4Lw9Xc3Vb6Nj1Hs5Pd0Fg2Ya8Ue",
  openai: "sk-" + "proj-" + "T4k9Rm2Qz7Lw3Xc8Vb1Nj6Hs0Pd5Fg9",
  anthropic: "sk-" + "ant-" + "api03-" + "Zr8Kq2Mt7Lw4Xc9Vb3Nj",
  slack: "xox" + "b-" + "2048-9921-Kq7Zt4Lw9Xc3Vb",
  stripe: "sk" + "_live_" + "51Hq8Zr2Kt7Lw4Xc9Vb3Nj6Ms",
  google: "AI" + "za" + "SyB7Kq2Mt9Lw4Xc8Vb3Nj6Hs1Pd5Fg0Ra2Q",
  jwt:
    "ey" + "JhbGciOiJIUzI1NiJ9" + ".ey" + "JzdWIiOiJ1c2VyNDIifQ" + ".Qm9yZ2VkU2lnbmF0dXJlVmFsdWU",
  password: "Tr0ub4dor&3-horse",
  dbPass: "pgS3cr3tVal9",
  keyBody: "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\nggSjAgEAAoIBAQC7Vt2Kq9Zr4Lm8Xc3Vb6Nj",
  // Shapes the content detector does not block, so files holding them are served with the
  // value redacted (S1).
  huggingface: "hf" + "_" + "Kq7Zt4Lw9Xc3Vb6Nj1Hs5Pd0Fg2Ya8UeRm",
  stripeTest: "sk" + "_test_" + "51Hq8Zr2Kt7Lw4Xc9Vb3Nj6Ms",
  stripeRestricted: "rk" + "_test_" + "72Mt7Lw4Xc9Vb3Nj6Hs1Pd5F",
  sendgrid: "SG" + "." + "Kq7Zt4Lw9Xc3Vb6Nj1Hs5P" + "." + "d0Fg2Ya8UeRm4Tz7Qw1Ex9Cv",
  slackWebhookPath: "T0" + "4K9WXT3VB/B07Q7RZ2M4K/" + "Zr8Kq2Mt7Lw4Xc9Vb3Nj6Hs1",
  azureKey: "Zr8Kq2Mt7Lw4Xc9Vb3Nj6Hs1Pd5Fg0Ra2Q" + "yT4k9Rm2Qz7Lw3Xc8Vb1Nj6Hs0Pd5Fg9Ab==",
  basicAuth: "YWRtaW46" + "cGdTM2NyM3RWYWw5",
  apiValue: "k7Zt4Lw9" + "Xc3Vb6Nj1Hs5",
};
