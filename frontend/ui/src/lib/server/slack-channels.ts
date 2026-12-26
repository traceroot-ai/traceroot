import type { WebClient } from "@traceroot/slack";

const PAGE_SIZE = 1000;
const ALL_TYPES = "public_channel,private_channel";

export interface SlackChannel {
  id: string;
  name: string;
  isPrivate: boolean;
}

export function isMissingScope(err: unknown): boolean {
  return (err as { data?: { error?: string } } | undefined)?.data?.error === "missing_scope";
}

export async function* iterateSlackChannels(
  client: WebClient,
  types: string = ALL_TYPES,
): AsyncGenerator<SlackChannel> {
  let cursor: string | undefined;
  do {
    const page = await client.conversations.list({
      exclude_archived: true,
      types,
      limit: PAGE_SIZE,
      cursor,
    });
    for (const ch of page.channels ?? []) {
      yield { id: ch.id ?? "", name: ch.name ?? "", isPrivate: !!ch.is_private };
    }
    cursor = page.response_metadata?.next_cursor;
  } while (cursor);
}

// Slack has no lookup by name: `conversations.info` only takes an ID.
export async function findSlackChannelByName(
  client: WebClient,
  name: string,
): Promise<SlackChannel | null> {
  const wanted = name.trim().replace(/^#/, "").toLowerCase();
  const search = async (types: string) => {
    for await (const channel of iterateSlackChannels(client, types)) {
      if (channel.name === wanted) return channel;
    }
    return null;
  };
  try {
    return await search(ALL_TYPES);
  } catch (err) {
    // Installs from before the private-channel scope can only list public channels.
    if (!isMissingScope(err)) throw err;
    return search("public_channel");
  }
}
