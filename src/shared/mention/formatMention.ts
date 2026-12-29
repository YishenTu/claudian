export function formatVaultFileMention(path: string): string {
  return `@${path} `;
}

export function formatFolderMention(path: string): string {
  return `@${path}/ `;
}
