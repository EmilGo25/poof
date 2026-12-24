export interface PullRequest {
  number: number;
  url: string;
}

export async function openPullRequest(o: {
  token: string;
  fullName: string;
  head: string;
  base: string;
  title: string;
  body: string;
}): Promise<PullRequest> {
  const res = await fetch(`https://api.github.com/repos/${o.fullName}/pulls`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${o.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'poof-factory',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ title: o.title, head: o.head, base: o.base, body: o.body, maintainer_can_modify: true }),
  });
  if (!res.ok) throw new Error(`GitHub: opening PR failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const pr = (await res.json()) as { number: number; html_url: string };
  return { number: pr.number, url: pr.html_url };
}
