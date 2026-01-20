import "dotenv/config";
import { graphql } from "@octokit/graphql";
import path from "node:path";
import { notify } from "./notify.js";

const githubMarkUrl = path.join(
	import.meta.dirname,
	"images",
	"github-mark.png",
);

// Configuration
const POLL_INTERVAL_MS = 60_000; // Check every minute
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;

if (!GITHUB_TOKEN) {
	console.error("Error: GITHUB_TOKEN environment variable is required");
	console.error("Create a token at https://github.com/settings/tokens");
	console.error("Required scopes: repo, read:user");
	process.exit(1);
}

console.log(`GitHub access token: ${GITHUB_TOKEN.substring(0, 8)}...`);

const gql = graphql.defaults({
	headers: {
		authorization: `token ${GITHUB_TOKEN}`,
	},
});

// Track seen notifications to avoid duplicates
const seenEvents = new Set<string>();

interface PREvent {
	id: string;
	type: "review" | "comment" | "review_comment" | "review_requested";
	prTitle: string;
	prUrl: string;
	actor: string;
	body?: string;
	repo: string;
	createdAt: Date;
}

interface ReviewNode {
	id: string;
	author: { login: string } | null;
	body: string;
	submittedAt: string;
	state: string;
}

interface CommentNode {
	id: string;
	author: { login: string } | null;
	body: string;
	createdAt: string;
}

interface ReviewThreadNode {
	comments: {
		nodes: CommentNode[];
	};
}

interface PRNode {
	number: number;
	title: string;
	url: string;
	repository: {
		nameWithOwner: string;
	};
	reviews: {
		nodes: ReviewNode[];
	};
	comments: {
		nodes: CommentNode[];
	};
	reviewThreads: {
		nodes: ReviewThreadNode[];
	};
}

interface SearchResponse {
	search: {
		nodes: PRNode[];
	};
	viewer: {
		login: string;
	};
}

interface GitHubNotification {
	id: string;
	reason: string;
	updated_at: string;
	subject: {
		title: string;
		url: string | null;
		type: string;
	};
	repository: {
		full_name: string;
		html_url: string;
	};
}

async function checkReviewRequests(since: Date): Promise<PREvent[]> {
	const response = await fetch(
		`https://api.github.com/notifications?since=${since.toISOString()}&reason=review_requested`,
		{
			headers: {
				Authorization: `token ${GITHUB_TOKEN}`,
				Accept: "application/vnd.github.v3+json",
			},
		},
	);

	if (!response.ok) {
		console.error("Failed to fetch notifications:", response.statusText);
		return [];
	}

	const notifications: GitHubNotification[] = await response.json();
	const events: PREvent[] = [];

	for (const notif of notifications) {
		if (
			notif.reason === "review_requested" &&
			notif.subject.type === "PullRequest"
		) {
			// Convert API URL to web URL
			const prUrl = notif.subject.url
				? notif.subject.url
						.replace("api.github.com/repos", "github.com")
						.replace("/pulls/", "/pull/")
				: notif.repository.html_url;

			events.push({
				id: `notif-${notif.id}`,
				type: "review_requested",
				prTitle: notif.subject.title,
				prUrl,
				actor: notif.repository.full_name.split("/")[0],
				body: `You were requested to review this PR`,
				repo: notif.repository.full_name,
				createdAt: new Date(notif.updated_at),
			});
		}
	}

	return events;
}

const PR_QUERY = `
  query($searchQuery: String!) {
    viewer {
      login
    }
    search(query: $searchQuery, type: ISSUE, first: 50) {
      nodes {
        ... on PullRequest {
          number
          title
          url
          repository {
            nameWithOwner
          }
          reviews(last: 20) {
            nodes {
              id
              author {
                login
              }
              body
              submittedAt
              state
            }
          }
          comments(last: 20) {
            nodes {
              id
              author {
                login
              }
              body
              createdAt
            }
          }
          reviewThreads(last: 20) {
            nodes {
              comments(last: 10) {
                nodes {
                  id
                  author {
                    login
                  }
                  body
                  createdAt
                }
              }
            }
          }
        }
      }
    }
  }
`;

const IGNORED_AUTHORS = new Set(["claude"]);

function shouldIgnoreAuthor(login: string | undefined, username: string): boolean {
	if (!login) return false;
	if (login === username) return true;
	return IGNORED_AUTHORS.has(login);
}

function extractEvents(data: SearchResponse, since: Date): PREvent[] {
	const events: PREvent[] = [];
	const username = data.viewer.login;

	for (const pr of data.search.nodes) {
		if (!pr.repository) continue;

		const repo = pr.repository.nameWithOwner;

		// Process reviews
		for (const review of pr.reviews.nodes) {
			if (
				!shouldIgnoreAuthor(review.author?.login, username) &&
				review.submittedAt &&
				new Date(review.submittedAt) > since
			) {
				events.push({
					id: review.id,
					type: "review",
					prTitle: pr.title,
					prUrl: pr.url,
					actor: review.author?.login ?? "Unknown",
					body: review.body || `Review: ${review.state}`,
					repo,
					createdAt: new Date(review.submittedAt),
				});
			}
		}

		// Process PR comments (issue comments)
		for (const comment of pr.comments.nodes) {
			if (
				!shouldIgnoreAuthor(comment.author?.login, username) &&
				new Date(comment.createdAt) > since
			) {
				events.push({
					id: comment.id,
					type: "comment",
					prTitle: pr.title,
					prUrl: pr.url,
					actor: comment.author?.login ?? "Unknown",
					body: comment.body,
					repo,
					createdAt: new Date(comment.createdAt),
				});
			}
		}

		// Process review thread comments (inline code comments)
		for (const thread of pr.reviewThreads.nodes) {
			for (const comment of thread.comments.nodes) {
				if (
					!shouldIgnoreAuthor(comment.author?.login, username) &&
					new Date(comment.createdAt) > since
				) {
					events.push({
						id: comment.id,
						type: "review_comment",
						prTitle: pr.title,
						prUrl: pr.url,
						actor: comment.author?.login ?? "Unknown",
						body: comment.body,
						repo,
						createdAt: new Date(comment.createdAt),
					});
				}
			}
		}
	}

	return events;
}

function sendNotification(event: PREvent): void {
	const typeLabels = {
		review: "New Review",
		comment: "New Comment",
		review_comment: "New Code Comment",
		review_requested: "Review Requested",
	};

	const title = `${typeLabels[event.type]} from ${event.actor}`;
	const message = `${event.prTitle}\n${event.body?.slice(0, 100) ?? ""}`;

	console.log(
		`[${new Date().toISOString()}] ${title}: ${event.prTitle} • ${event.prUrl}`,
	);

	notify({
		title,
		message,
		open: event.prUrl,
		sound: true,
		contentImage: githubMarkUrl,
	});
}

async function checkForUpdates(username: string, since: Date): Promise<Date> {
	console.log(`[${new Date().toISOString()}] Checking for updates...`);

	const data = await gql<SearchResponse>(PR_QUERY, {
		searchQuery: `is:pr author:${username} is:open`,
	});

	console.log(`Monitoring ${data.search.nodes.length} open pull requests:`);
	for (const pr of data.search.nodes) {
		if (pr.url) {
			console.log(`  - ${pr.url}`);
		}
	}

	// Get events from my PRs
	const prEvents = extractEvents(data, since);

	// Get review request notifications
	const reviewRequestEvents = await checkReviewRequests(since);

	const allEvents = [...prEvents, ...reviewRequestEvents];
	let latestEvent = since;

	for (const event of allEvents) {
		if (!seenEvents.has(event.id)) {
			seenEvents.add(event.id);
			sendNotification(event);

			if (event.createdAt > latestEvent) {
				latestEvent = event.createdAt;
			}
		}
	}

	return latestEvent;
}

async function initializeSeen(username: string): Promise<{ prCount: number }> {
	const since = new Date(Date.now() - 24 * 60 * 60 * 1000); // Last 24 hours

	const data = await gql<SearchResponse>(PR_QUERY, {
		searchQuery: `is:pr author:${username} is:open`,
	});

	const prEvents = extractEvents(data, since);
	for (const event of prEvents) {
		seenEvents.add(event.id);
	}

	// Also mark existing review requests as seen
	const reviewRequestEvents = await checkReviewRequests(since);
	for (const event of reviewRequestEvents) {
		seenEvents.add(event.id);
	}

	return { prCount: data.search.nodes.length };
}

async function main(): Promise<void> {
	console.log("GitHub PR Alert Monitor");
	console.log("=======================");

	// Get authenticated user
	const { viewer } = await gql<{ viewer: { login: string } }>(`
    query {
      viewer {
        login
      }
    }
  `);

	const username = viewer.login;
	console.log(`Authenticated as: ${username}`);

	// Start checking from now
	let lastCheck = new Date();
	console.log(`Starting to monitor from: ${lastCheck.toISOString()}`);
	console.log(`Poll interval: ${POLL_INTERVAL_MS / 1000} seconds\n`);

	// Mark existing events as seen
	const { prCount } = await initializeSeen(username);
	console.log(`Found ${prCount} open PRs to monitor`);
	console.log(`Marked ${seenEvents.size} existing events as seen\n`);

	// Send a test notification
	notify({
		title: "GitHub Alerts Active",
		message: `Monitoring ${prCount} open PRs for ${username}`,
		sound: false,
		contentImage: githubMarkUrl,
		open: "https://github.com/pulls",
	});

	// Poll loop
	while (true) {
		try {
			lastCheck = await checkForUpdates(username, lastCheck);
		} catch (error) {
			console.error("Error during update check:", error);
		}

		await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
	}
}

main().catch((error) => {
	console.error("Fatal error:", error);
	process.exit(1);
});
