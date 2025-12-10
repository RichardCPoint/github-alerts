import { execFile } from "node:child_process";
import notifier from "node-notifier";

// Uses terminal-notifier for macOS notifications
// Install with: brew install terminal-notifier

let errorShown = false;

export function notify({
	title,
	subtitle,
	message,
	open,
	contentImage,
	sound: soundFromOptions = false,
	timeout = false,
}: {
	title: string;
	subtitle?: string;
	message: string;
	open?: string;
	contentImage?: string;
	sound?: string | boolean;
	timeout?: false | number;
}): void {
	const sound = soundFromOptions === true ? "default" : soundFromOptions;

	// const args = ["-title", title, "-message", message];
	// if (open) {
	// 	args.push("-open", open);
	// }
	// if (contentImage) {
	// 	args.push("-contentImage", contentImage);
	// }
	// if (subtitle) {
	// 	args.push("-subtitle", subtitle);
	// }
	// if (sound) {
	// 	args.push("-sound", sound);
	// }
	// execFile("terminal-notifier", args, (error) => {
	// 	if (error) {
	// 		if (!errorShown) {
	// 			errorShown = true;
	// 			console.error(
	// 				"Failed to send notification (is terminal-notifier installed?):",
	// 				error.message,
	// 			);
	// 		}

	notifier.notify({
		title,
		subtitle,
		message,
		open,
		contentImage,
		sound,
		timeout: timeout === false ? 60 * 60 * 24 * 365.24 : timeout,
	});
	// }
	// });
}
