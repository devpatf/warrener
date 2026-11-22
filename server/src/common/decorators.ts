import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import { Actor, actorOf, AppRequest, UserPrincipal } from './principal';

export const IS_PUBLIC = 'wrn:public';
export const IS_MEMBER = 'wrn:member';
export const IS_AGENT = 'wrn:agent';
export const OPTIONAL_AUTH = 'wrn:optional-auth';
export const REQUIRE_SCOPE = 'wrn:scope';
export const SCOPES_IN_HANDLER = 'wrn:scopes-in-handler';

/** No authentication. */
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** Authentication optional: principal is attached when present. */
export const OptionalAuth = () => SetMetadata(OPTIONAL_AUTH, true);
/** Members (not only admins) may call this route. */
export const MemberAllowed = () => SetMetadata(IS_MEMBER, true);
/** Agent API: user guard skipped, AgentGuard authenticates. */
export const AgentRoute = () => SetMetadata(IS_AGENT, true);
/** API keys need this scope (identity management requires 'admin'). */
export const RequireScope = (scope: 'admin') => SetMetadata(REQUIRE_SCOPE, scope);
/** The handler checks API key scopes itself (MCP: every call is a POST, scope depends on the tool). */
export const ScopesInHandler = () => SetMetadata(SCOPES_IN_HANDLER, true);

export const CurrentPrincipal = createParamDecorator(
  (_d: unknown, ctx: ExecutionContext): UserPrincipal => ctx.switchToHttp().getRequest<AppRequest>().principal!,
);

export const CurrentActor = createParamDecorator(
  (_d: unknown, ctx: ExecutionContext): Actor => actorOf(ctx.switchToHttp().getRequest<AppRequest>()),
);
