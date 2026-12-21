/**
 * Reads the headers / cookies / auth blocks of a request out of the editor
 * JSON. Shared by the request builder (plugin.ts) and schema introspection,
 * so a schema fetch reaches the same endpoint with the same credentials a
 * normal run would.
 */

export interface DocNode {
  type?: string;
  attrs?: Record<string, any>;
  content?: DocNode[];
  text?: string;
}

export interface HeaderRow {
  key: string;
  value: string;
  enabled: boolean;
}

export interface RequestAuth {
  enabled: boolean;
  type: string;
  config: Record<string, any>;
}

/** Read headers from the TipTap table structure (headers-table > table > tableRow > tableCell). */
export function readTableHeaders(content: DocNode[] | undefined, type: string): HeaderRow[] {
  const result: HeaderRow[] = [];
  content?.forEach((rootNode) => {
    if (rootNode.type !== type) return;
    rootNode.content?.forEach((node) => {
      if (node.type !== 'table') return;
      node.content?.forEach((rowNode) => {
        if (rowNode.type !== 'tableRow' || rowNode.attrs?.disabled) return;
        let key = '', value = '';
        rowNode.content?.forEach((cellNode, cellIndex) => {
          if (cellNode.type === 'tableCell') {
            const text = (cellNode.content?.[0]?.content?.[0]?.text || '').trim();
            if (cellIndex === 0) key = text;
            else if (cellIndex === 1) value = text;
          }
        });
        if (key) result.push({ key, value, enabled: true });
      });
    });
  });
  return result;
}

/** Read the auth node and map it to the orchestrator format. */
export function readAuth(content: DocNode[] | undefined): RequestAuth | undefined {
  const authNode = content?.find((n) => n.type === 'auth');
  if (!authNode?.attrs) return undefined;
  const authType = authNode.attrs.authType;
  if (!authType || authType === 'inherit' || authType === 'none') return undefined;
  const typeMapping: Record<string, string> = {
    bearer: 'bearer-token', basic: 'basic-auth', apiKey: 'api-key',
    oauth2: 'oauth2', oauth1: 'oauth1', digest: 'digest-auth',
    ntlm: 'ntlm', awsSignature: 'aws-signature', hawk: 'hawk',
  };
  const mappedType = typeMapping[authType];
  if (!mappedType) return undefined;
  const config: Record<string, string> = {};
  authNode.content?.forEach((node) => {
    if (node.type === 'table') {
      node.content?.forEach((rowNode) => {
        if (rowNode.type === 'tableRow') {
          let k = '', v = '';
          rowNode.content?.forEach((cellNode, idx) => {
            if (cellNode.type === 'tableCell') {
              const text = (cellNode.content?.[0]?.content?.[0]?.text || '').trim();
              if (idx === 0) k = text; else if (idx === 1) v = text;
            }
          });
          if (k) config[k] = v;
        }
      });
    }
  });
  let finalConfig: any = config;
  if (authType === 'bearer') finalConfig = { token: config.token || '' };
  else if (authType === 'basic') finalConfig = { username: config.username || '', password: config.password || '' };
  else if (authType === 'apiKey') finalConfig = { key: config.key || '', value: config.value || '', in: config.add_to || 'header' };
  // The remaining types are mapped like the core's parseAuthNode. Without this the table
  // keys (consumer_key, access_token, ...) stay unmapped and the request goes out with
  // empty credentials.
  else if (authType === 'oauth1') finalConfig = { consumerKey: config.consumer_key || '', consumerSecret: config.consumer_secret || '', token: config.access_token || '', tokenSecret: config.token_secret || '', signatureMethod: config.signature_method || 'HMAC-SHA1' };
  else if (authType === 'digest') finalConfig = { username: config.username || '', password: config.password || '', realm: config.realm || '', algorithm: config.algorithm || 'MD5' };
  else if (authType === 'ntlm') finalConfig = { username: config.username || '', password: config.password || '', domain: config.domain || '', workstation: config.workstation || '' };
  else if (authType === 'awsSignature') finalConfig = { accessKey: config.access_key || '', secretKey: config.secret_key || '', sessionToken: config.session_token || '', region: config.region || 'us-east-1', service: config.service || 'execute-api' };
  else if (authType === 'oauth2') {
    let oauth2Attrs: any = {};
    try {
      const raw = authNode.attrs?.oauth2Config;
      if (raw) oauth2Attrs = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {}
    const varPrefix = oauth2Attrs.variablePrefix || 'oauth2';
    finalConfig = {
      accessToken: `{{process.${varPrefix}_access_token}}`,
      tokenType: `{{process.${varPrefix}_token_type}}`,
      headerPrefix: oauth2Attrs.headerPrefix || 'Bearer',
      addTokenTo: oauth2Attrs.addTokenTo || 'header',
      autoRefresh: oauth2Attrs.autoRefresh === true,
      variablePrefix: varPrefix,
      grantType: oauth2Attrs.grantType || 'authorization_code',
      tokenUrl: config.token_url || oauth2Attrs.tokenUrl || '',
      clientId: config.client_id || oauth2Attrs.clientId || '',
      clientSecret: config.client_secret || oauth2Attrs.clientSecret || '',
      scope: config.scope || '',
      refreshToken: `{{process.${varPrefix}_refresh_token}}`,
    };
  }
  return { enabled: true, type: mappedType, config: finalConfig };
}

/**
 * Replaces imported (linkedBlock) nodes with the blocks they point to, so an
 * Auth or Headers block shared from another file counts like one written in
 * the request itself. Without it a schema fetch would leave the imported
 * credentials out and the endpoint would answer 401/403.
 *
 * `expand` is the app's expandLinkedBlocksInDoc. If it is missing or fails,
 * the document is returned as it was, so a schema fetch still goes out.
 */
export async function withLinkedBlocksExpanded(
  content: DocNode[] | undefined,
  expand?: (doc: any, options?: any) => Promise<any>,
  { retries = 3, delayMs = 400 }: { retries?: number; delayMs?: number } = {},
): Promise<DocNode[]> {
  const nodes = content ?? [];
  if (!expand || !nodes.some((n) => n.type === 'linkedBlock')) return nodes;
  // Right after the app starts, a restored tab can ask for its schema before the active
  // project is known, so the imported file can't be found yet. Try again a few times
  // while imports are still unresolved; a link that is really broken costs only this wait.
  let current = nodes;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const expanded = await expand({ type: 'doc', content: nodes }, { forceRefresh: true });
      if (Array.isArray(expanded?.content)) {
        current = expanded.content;
        if (!current.some((n) => n.type === 'linkedBlock')) return current;
      }
    } catch {
      // keep what we have and try again
    }
    if (attempt < retries && delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  }
  return current;
}

/**
 * The slice of the document that makes up one request: the nodes around the
 * gqlquery with the given uid, up to the neighbouring request-separators.
 * A multi-request file keeps each request's auth/headers in its own section.
 */
export function sectionContent(content: DocNode[] | undefined, queryUid?: string): DocNode[] {
  if (!content?.length) return [];
  const qIdx = content.findIndex((n) => n.type === 'gqlquery' && (!queryUid || n.attrs?.uid === queryUid));
  if (qIdx < 0) return content;
  let start = qIdx;
  while (start > 0 && content[start - 1].type !== 'request-separator') start--;
  let end = qIdx;
  while (end < content.length - 1 && content[end + 1].type !== 'request-separator') end++;
  return content.slice(start, end + 1);
}

/**
 * The OAuth 1.0 Authorization header a normal run sends (sendRequestHybrid.ts): the
 * PLAINTEXT signature method, whatever signature method the block names. The secrets
 * are resolved before they are URI-encoded, because the encoding would hide any
 * {{variable}} from the main process.
 */
async function oauth1Header(
  config: Record<string, any>,
  resolveVariables: (text: string) => Promise<string>,
): Promise<string> {
  const parts: string[] = [];
  if (config.consumerKey) parts.push(`oauth_consumer_key="${config.consumerKey}"`);
  if (config.token) parts.push(`oauth_token="${config.token}"`);
  parts.push('oauth_signature_method="PLAINTEXT"');
  let signature = `${config.consumerSecret || ''}&${config.tokenSecret || ''}`;
  try {
    signature = (await resolveVariables(signature)) ?? signature;
  } catch {
    // Unresolved variables are left for the main process to report.
  }
  parts.push(`oauth_signature="${encodeURIComponent(signature)}"`);
  parts.push(`oauth_timestamp="${Math.floor(Date.now() / 1000)}"`);
  parts.push(`oauth_nonce="${Math.random().toString(36).substring(2)}"`);
  parts.push('oauth_version="1.0"');
  return `OAuth ${parts.join(', ')}`;
}

/**
 * Auth types the main process applies, because they sign or answer the request as it is finally
 * sent: AWS Signature, Hawk, Digest and NTLM. The other types are added to the headers here.
 */
const MAIN_PROCESS_AUTH_TYPES = ['aws-signature', 'hawk', 'digest-auth', 'ntlm'];

/**
 * Headers and query params for an introspection request against `section`:
 * Content-Type, the request's header and cookie blocks, and credentials from
 * its auth block. Bearer, basic, API-key, OAuth 1.0 and OAuth 2.0 auth are applied,
 * as on a normal run. AWS Signature, Hawk, Digest and NTLM are returned as `auth` for the
 * main process to apply, as it does for every other request.
 * {{variables}} are left raw — sendSecure resolves them.
 */
export async function buildIntrospectionRequestParts(
  section: DocNode[],
  resolveVariables: (text: string) => Promise<string> = async (text) => text,
): Promise<{
  headers: HeaderRow[];
  queryParams: HeaderRow[];
  /** The auth block, for the types the main process applies to the finished request. */
  auth?: RequestAuth;
}> {
  const headers: HeaderRow[] = [];
  const queryParams: HeaderRow[] = [];
  const setHeader = (key: string, value: string) => {
    const idx = headers.findIndex((h) => h.key.toLowerCase() === key.toLowerCase());
    if (idx !== -1) headers[idx] = { key, value, enabled: true };
    else headers.push({ key, value, enabled: true });
  };

  const auth = readAuth(section);
  if (auth?.enabled) {
    if (auth.type === 'bearer-token' && auth.config.token) {
      setHeader('Authorization', `Bearer ${auth.config.token}`);
    } else if (auth.type === 'basic-auth') {
      const credentials = `${auth.config.username}:${auth.config.password}`;
      // Variables can't be resolved before encoding; skip rather than send a bogus value.
      if (!credentials.includes('{{')) setHeader('Authorization', `Basic ${btoa(credentials)}`);
    } else if (auth.type === 'api-key' && auth.config.key) {
      if (auth.config.in === 'query') queryParams.push({ key: auth.config.key, value: auth.config.value || '', enabled: true });
      else setHeader(auth.config.key, auth.config.value || '');
    } else if (auth.type === 'oauth1') {
      setHeader('Authorization', await oauth1Header(auth.config, resolveVariables));
    } else if (auth.type === 'oauth2' && auth.config.accessToken) {
      // The token is a {{process.<prefix>_access_token}} placeholder, resolved by the
      // main process like any other runtime variable. Same placement as a normal run.
      if (auth.config.addTokenTo === 'query') queryParams.push({ key: 'access_token', value: auth.config.accessToken, enabled: true });
      else setHeader('Authorization', `${auth.config.headerPrefix || auth.config.tokenType || 'Bearer'} ${auth.config.accessToken}`);
    }
  }

  setHeader('Content-Type', 'application/json');
  for (const row of readTableHeaders(section, 'headers-table')) setHeader(row.key, row.value);

  const cookies = readTableHeaders(section, 'cookies-table');
  if (cookies.length > 0) {
    const cookieString = cookies.map((c) => `${c.key}=${c.value}`).join('; ');
    const existing = headers.find((h) => h.key.toLowerCase() === 'cookie');
    if (existing) existing.value += '; ' + cookieString;
    else headers.push({ key: 'Cookie', value: cookieString, enabled: true });
  }

  return { headers, queryParams, auth: auth && MAIN_PROCESS_AUTH_TYPES.includes(auth.type) ? auth : undefined };
}
