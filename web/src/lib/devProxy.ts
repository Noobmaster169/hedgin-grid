/**
 * The dev proxy presents only the Vite page's own requests as coming from the bot's page. Any other
 * Origin is forwarded unchanged, so the bot's Origin guard still refuses other local sites.
 */
export function proxiedOrigin(origin: string | undefined, viteHost: string | undefined, bot: string): string | undefined {
  if (!origin || !viteHost) return origin;
  return origin === `http://${viteHost}` ? bot : origin;
}
