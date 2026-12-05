import { PUBLIC_API_URL } from '$env/static/public';
import { getAuthorizationHeaders, getLoginUrlWithRedirect, getTokens, getUserFromToken, hasValidToken } from '$lib/auth/auth';
import { redirect } from '@sveltejs/kit';

export async function load({ params, url }) {
	// -- Auth steps
	if (!hasValidToken(params)) {
		redirect(307, getLoginUrlWithRedirect(url.href));
	}
	// fixme to be refactored to be generalised (and store token? Maybe?)
	const accessToken = getTokens(params).access_token;
	if (!accessToken) {
		redirect(308, '');
	}
	const user = getUserFromToken(accessToken);
	if (
		!(
			user.realm_access.roles.includes('onkosten') ||
			user.realm_access.roles.includes('staff') ||
			user.realm_access.roles.includes('webmaster')
		)
	) {
		redirect(308, '');
	}

	// -- Fetch account
	const resp = await fetch(`${PUBLIC_API_URL}/account/billing`, {
		method: 'GET',
		headers: getAuthorizationHeaders(params, { 'Content-Type': 'application/json' })
	});
	const billing = await resp.json();
	return { billing };
}
