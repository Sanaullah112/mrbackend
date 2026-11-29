
export function aiProvider() {
  return (process.env.AI_PROVIDER || "groq").toLowerCase();
}

export function aiConfigured() {
  const provider = aiProvider();

  if (provider === "groq") {
    return Boolean(process.env.GROQ_API_KEY);
  }

  if (provider === "gemini") {
    return Boolean(process.env.GEMINI_API_KEY);
  }

  if (provider === "anthropic") {
    return Boolean(process.env.ANTHROPIC_API_KEY);
  }

  return false;
}
