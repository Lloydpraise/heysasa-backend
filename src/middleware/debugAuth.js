export function isDebugTokenValid(req) {
    const configuredToken = process.env.DEBUG_TOKEN;
    if (!configuredToken) return false;

    const rawHeaderToken = req.headers['x-debug-token'] ?? req.headers['debug-token'];
    const headerToken = Array.isArray(rawHeaderToken)
        ? rawHeaderToken[0]
        : rawHeaderToken;

    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const queryToken = typeof req.query?.token === 'string' ? req.query.token : null;
    const providedToken = (typeof headerToken === 'string' ? headerToken.trim() : '') || bearerToken || queryToken;

    return !!providedToken && providedToken === configuredToken;
}

export function requireDebugToken(req, res, next) {
    const configuredToken = process.env.DEBUG_TOKEN;
    if (!configuredToken) {
        return res.status(503).json({ ok: false, error: 'debug_token_not_configured' });
    }

    if (!isDebugTokenValid(req)) {
        return res.status(401).json({ ok: false, error: 'invalid_debug_token' });
    }

    return next();
}

export default requireDebugToken;

// The daily health check only needs to READ the health report, so it gets its own token (HEALTH_REPORT_TOKEN)
// that opens nothing else. DEBUG_TOKEN also works, so the console can show the report.
export function requireHealthToken(req, res, next) {
    const healthToken = process.env.HEALTH_REPORT_TOKEN?.trim();
    if (healthToken) {
        const raw = req.headers['x-health-token'];
        const provided = (Array.isArray(raw) ? raw[0] : raw)?.trim();
        if (provided && provided === healthToken) return next();
    }
    if (isDebugTokenValid(req)) return next();
    if (!healthToken && !process.env.DEBUG_TOKEN) {
        return res.status(503).json({ ok: false, error: 'health_token_not_configured' });
    }
    return res.status(401).json({ ok: false, error: 'invalid_health_token' });
}
