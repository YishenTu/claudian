import { extractClaudeTextContent } from './claudeTextContent';

/** Interim Monitor events identify the task but have no completion status. */
export function parseClaudeTaskPrompt(content: unknown) {
  const text = extractClaudeTextContent(content);
  if (!text.trimStart().startsWith('<task-notification>')) return null;
  const taskId = extractXMLTag(text, 'task-id');
  if (!taskId) return null;
  const status = extractXMLTag(text, 'status');
  if (status) return { kind: 'completion' as const, taskId, status, text };
  return extractXMLTag(text, 'event') ? { kind: 'event' as const, taskId } : null;
}

/** Consumed task-notification content shared by native replay and live user echoes. */
export function parseClaudeTaskNotification(
  content: unknown,
): { taskId: string; content: string; hasResult: boolean } | null {
  const prompt = parseClaudeTaskPrompt(content);
  if (prompt?.kind !== 'completion') return null;
  const { taskId, text, status } = prompt;
  const result = extractXMLTag(text, 'result');
  return {
    taskId,
    content: result ?? extractXMLTag(text, 'summary') ?? `Background task ${status}.`,
    hasResult: result !== null,
  };
}

export function extractXMLTag(content: string, tagName: string): string | null {
  const regex = new RegExp(`<${tagName}>\\s*([\\s\\S]*?)\\s*</${tagName}>`, 'i');
  const match = content.match(regex);
  if (!match || !match[1]) {
    return null;
  }

  const trimmed = match[1].trim();
  return trimmed.length > 0 ? trimmed : null;
}
