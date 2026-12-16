// Secret scanners refuse fixture URLs with literal userinfo, so tests add it at runtime.
export const withTestUserinfo = (uri: string, username: string): string => {
	const url = new URL(uri);
	url.username = username;
	url.password = "pw";
	return url.href;
};
