import {validRedirectUri,matchesRedirectUri,authorizationCsp} from './redirect-uri.js';
import { randomUUID, createHash } from 'node:crypto';
import { rateLimit } from 'express-rate-limit';
import { digest, randomToken, sameSecret } from './config.js';
import { durableOAuthState } from './state.js';

const escape = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const scopesSupported = ['phone.read','phone.write'];
export function installOAuth(app, config) {
  const state = durableOAuthState(config.stateFile, config.publicUrl);
  const {clients, access, refresh, persist} = state;
  const pending = new Map(), codes = new Map();
  const metadata = {
    issuer: config.publicUrl,
    authorization_endpoint: `${config.publicUrl}/authorize`,
    token_endpoint: `${config.publicUrl}/token`,
    registration_endpoint: `${config.publicUrl}/register`,
    revocation_endpoint: `${config.publicUrl}/revoke`,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code','refresh_token'],
    code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: scopesSupported,
  };
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const map of [pending,codes,access,refresh,clients]) for (const [key,value] of map) if (value.expires < now) map.delete(key);
    persist();
  }, 60000).unref();
  // Optional bounded diagnostics: never emit identifiers, URLs, scopes, headers or tokens.
  let diagnosticWindow = 0, diagnosticCount = 0;
  const reject = (res, route, reason, error = 'invalid_request', status = 400) => {
    if (config.oauthDiagnostics === true || typeof config.oauthDiagnostic === 'function') {
      const now = Date.now();
      if (now - diagnosticWindow >= 60000) { diagnosticWindow = now; diagnosticCount = 0; }
      if (diagnosticCount < 30) {
        diagnosticCount++;
        const event = {event:'oauth_rejected',route,reason,status};
        try {
          if (typeof config.oauthDiagnostic === 'function') config.oauthDiagnostic(event);
          else console.warn(JSON.stringify(event));
        } catch { /* diagnostics must not affect authentication */ }
      }
    }
    return res.status(status).json({error});
  };
  const invalid = (res, error = 'invalid_request', status = 400) => res.status(status).json({error});
  const limited = (limit, windowMs) => rateLimit({windowMs,limit,standardHeaders:'draft-8',legacyHeaders:false});
  app.get('/.well-known/oauth-authorization-server', (_req,res) => res.json(metadata));
  app.get('/.well-known/openid-configuration', (_req,res) => res.json(metadata));
  const protectedResource = (_req,res) => res.json({
    resource: config.resource, authorization_servers:[config.publicUrl], scopes_supported:scopesSupported,
    bearer_methods_supported:['header'], resource_name:'Phone MCP',
  });
  app.get('/.well-known/oauth-protected-resource', protectedResource);
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResource);
  app.post('/register',limited(20,600000), (req,res) => {
    const body = req.body;
    if (!Array.isArray(body?.redirect_uris) || !body.redirect_uris.length || body.redirect_uris.length > 5 || clients.size >= 1000
      || (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== 'none')) return invalid(res,'invalid_client_metadata');
    try {
      for (const value of body.redirect_uris) {
        if (typeof value !== 'string' || value.length > 2048) throw new Error();

        if (!validRedirectUri(value)) throw new Error();
      }
      const id = randomUUID();
      const client = {client_id:id,client_name:String(body.client_name ?? 'Client MCP').slice(0,120),
        redirect_uris:body.redirect_uris,token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code']};
      clients.set(id,{...client,expires:Date.now()+30*86400000}); persist(); res.status(201).json(client);
    } catch { invalid(res,'invalid_redirect_uri'); }
  });
  app.get('/authorize',limited(60,600000), (req,res) => {
    const q = req.query, client = clients.get(q.client_id);
    if (!client) return reject(res,'authorize','client_unknown_or_cleaned');
    if (client.expires < Date.now()) return reject(res,'authorize','client_expired');
    if (!client.redirect_uris.some(uri => matchesRedirectUri(uri,q.redirect_uri))) return reject(res,'authorize','redirect_mismatch');
    if (q.response_type !== 'code') return reject(res,'authorize','response_type');
    if (q.code_challenge_method !== 'S256' || typeof q.code_challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge)) return reject(res,'authorize','pkce');
    if (q.state && (typeof q.state !== 'string' || q.state.length > 2048)) return reject(res,'authorize','state_format');
    if (q.resource && q.resource !== config.resource) return reject(res,'authorize','resource_mismatch');
    if (pending.size >= 1000) return reject(res,'authorize','pending_limit');
    const scopes = String(q.scope ?? 'phone.read phone.write').split(' ').filter(Boolean);
    if (!scopes.length || scopes.some(s => !scopesSupported.includes(s))) return reject(res,'authorize','scope','invalid_scope');
    const nonce = randomToken();
    pending.set(digest(nonce),{clientId:q.client_id,redirectUri:q.redirect_uri,challenge:q.code_challenge,state:q.state,
      scopes,approvalId:randomUUID(),approved:false,expires:Date.now()+300000});
    const request=pending.get(digest(nonce));
    res.set('Content-Security-Policy',authorizationCsp(q.redirect_uri));
    res.type('html').send(`<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Charles PhoneMCP — autorização do proprietário</title>
      <body><main><h1>Charles PhoneMCP — autorizar conexão</h1><p>Aplicativo solicitante: ${escape(client.client_name)} (nome informado pelo próprio cliente; confira também o destino abaixo).</p>
      <p>Esta autorização permite ${scopes.includes('phone.write') ? 'ler e controlar' : 'ler'} somente os aplicativos selecionados no PhoneMCP.</p>
      <p>Destino da conexão: <strong>${escape(new URL(q.redirect_uri).hostname)}</strong><br>${escape(q.redirect_uri)}</p>
      <p>Permissões solicitadas: ${escape(scopes.join(', '))}. Confira o destino antes de autorizar.</p>
      <p>O telefone precisa ter uma sessão ativa. Aplicativos, capturas e ações continuam limitados às permissões escolhidas no aparelho. Este servidor não solicita senhas nem instalação de software nesta página. O proprietário deve aprovar a solicitação pelo canal administrativo autenticado, fora do navegador.</p>
      <form method="post" action="/approve"><input type="hidden" name="nonce" value="${nonce}">
      <p>Referência da solicitação: <code>${escape(request.approvalId)}</code>. Confirme o cliente, destino e permissões no canal administrativo antes de continuar.</p>
      <p><button name="decision" value="allow">Concluir autorização previamente aprovada</button> <button name="decision" value="deny" formnovalidate>Recusar</button></p></form></main></body></html>`);
  });
  // Owner-only out-of-band approval: no password or bearer token in browser forms.
  // The administrator must compare request identity, destination and scopes with
  // the request they initiated. Approval never follows from the public reference alone.
  app.post('/admin/oauth/request',limited(20,600000),(req,res)=>{
    if(!sameSecret(req.headers.authorization,'Bearer '+config.adminPassword))return invalid(res,'unauthorized',401);
    const id=req.body?.approvalId;
    const request=[...pending.values()].find(v=>v.approvalId===id&&v.expires>Date.now());
    if(!request)return invalid(res,'request_not_found',404);
    const details={approvalId:request.approvalId,clientId:request.clientId,clientName:clients.get(request.clientId)?.client_name,redirectUri:request.redirectUri,scopes:request.scopes,expiresAt:request.expires,approved:request.approved};
    if(req.body?.decision==='allow'){
      if(request.approved||req.body.clientId!==request.clientId||req.body.redirectUri!==request.redirectUri||JSON.stringify(req.body.scopes)!==JSON.stringify(request.scopes))return invalid(res,'request_mismatch',409);
      request.approved=true;
      return res.json({...details,approved:true});
    }
    if(req.body?.decision!==undefined)return invalid(res,'invalid_decision');
    return res.json(details);
  });
  app.post('/approve',limited(8,900000),(req,res) => {
    const nonce = typeof req.body?.nonce === 'string' ? req.body.nonce : '';
    const request = pending.get(digest(nonce));
    if (!request || request.expires < Date.now()) return invalid(res);
    if (req.body.decision === 'deny') {
      pending.delete(digest(nonce)); const redirect = new URL(request.redirectUri); redirect.searchParams.set('error','access_denied');
      if (request.state) redirect.searchParams.set('state',request.state); return res.redirect(303,redirect.href);
    }
    if (req.body.decision !== 'allow' || !request.approved || Object.hasOwn(req.body,'password')) return invalid(res,'access_denied',401);
    pending.delete(digest(nonce)); const code = randomToken();
    codes.set(digest(code),{...request,expires:Date.now()+60000});
    const redirect = new URL(request.redirectUri); redirect.searchParams.set('code',code);
    if (request.state) redirect.searchParams.set('state',request.state); res.redirect(303,redirect.href);
  });
  function issue(grant) {
    const bearer = randomToken(), renewal = randomToken();
    const now = Date.now(), renewalExpiry = now+30*86400000;
    access.set(digest(bearer),{...grant,expires:now+3600000});
    refresh.set(digest(renewal),{...grant,expires:renewalExpiry});
    // A successful authenticated exchange must not leave its registration expiring
    // before the refresh token just issued. Never restore an unknown/expired client.
    const client = clients.get(grant.clientId);
    if (client && client.expires >= now) client.expires = Math.max(client.expires,renewalExpiry);
    persist();
    return {access_token:bearer,refresh_token:renewal,token_type:'Bearer',expires_in:3600,scope:grant.scopes.join(' ')};
  }
  app.post('/token',limited(60,600000),(req,res) => {
    const body = req.body ?? {}, client = clients.get(body.client_id);
    res.set('Cache-Control','no-store'); res.set('Pragma','no-cache');
    if (!client) return reject(res,'token','client_unknown_or_cleaned','invalid_client');
    if (client.expires < Date.now()) return reject(res,'token','client_expired','invalid_client');
    if (body.resource && body.resource !== config.resource) return reject(res,'token','resource_mismatch','invalid_target');
    if (body.grant_type === 'authorization_code') {
      const hashed = digest(body.code), grant = codes.get(hashed);
      if (!grant || grant.expires < Date.now() || grant.clientId !== body.client_id || grant.redirectUri !== body.redirect_uri
        || typeof body.code_verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(body.code_verifier)
        || !sameSecret(createHash('sha256').update(body.code_verifier).digest('base64url'),grant.challenge)) return reject(res,'token','authorization_code_rejected','invalid_grant');
      codes.delete(hashed); return res.json(issue({clientId:grant.clientId,scopes:grant.scopes,family:randomUUID()}));
    }
    if (body.grant_type === 'refresh_token') {
      const hashed = digest(body.refresh_token), grant = refresh.get(hashed);
      if (!grant) return reject(res,'token','refresh_unknown_rotated_or_cleaned','invalid_grant');
      if (grant.expires < Date.now()) return reject(res,'token','refresh_expired','invalid_grant');
      if (grant.clientId !== body.client_id) return reject(res,'token','refresh_client_mismatch','invalid_grant');
      // Scope order is not significant (RFC 6749 §3.3). Keep exact set equality;
      // no expansion, narrowing, or changes to the stored grant.
      if (body.scope) {
        if (typeof body.scope !== 'string') return reject(res,'token','refresh_scope_mismatch','invalid_scope');
        const requested = new Set(body.scope.split(' ')), original = new Set(grant.scopes);
        if (requested.size !== original.size || [...requested].some(s => !original.has(s))) return reject(res,'token','refresh_scope_mismatch','invalid_scope');
      }
      refresh.delete(hashed); return res.json(issue(grant));
    }
    return reject(res,'token','grant_type','unsupported_grant_type');
  });
  app.post('/revoke',limited(60,600000),(req,res) => {
    const hashed = digest(req.body?.token), grant = access.get(hashed) ?? refresh.get(hashed);
    if (grant && grant.clientId === req.body?.client_id) {
      for (const map of [access,refresh]) for (const [key,value] of map) if (value.family === grant.family) map.delete(key);
    }
    persist();
    res.status(200).end();
  });
  function authenticate(req,res,next) {
    const header = req.headers.authorization;
    const grant = typeof header === 'string' && /^Bearer [A-Za-z0-9_-]+$/.test(header) ? access.get(digest(header.slice(7))) : null;
    if (!grant || grant.expires < Date.now()) {
      res.set('WWW-Authenticate',`Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource/mcp", scope="phone.read phone.write"`);
      return reject(res,'mcp',grant?'access_expired':typeof header==='string'&&/^Bearer [A-Za-z0-9_-]+$/.test(header)?'access_unknown_or_cleaned':'bearer_missing_or_malformed','invalid_token',401);
    }
    req.phoneGrant = grant; next();
  }
  return {authenticate,close:() => { clearInterval(cleanup); persist(); }};
}
