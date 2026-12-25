import type * as AST from '../parser/ast.js';
import { QuereusError } from '../common/errors.js';
import { StatusCode } from '../common/types.js';
import type { PlanningContext } from './planning-context.js';

/**
 * Who named the object being asked about.
 *
 * - `statement` — the SQL being prepared named it, directly or through a view it reads.
 * - `schema` — a table's own definition named it: a column `default`, a generated column, a
 *   `check` constraint, or a foreign-key probe. The statement did not choose it; it is what the
 *   schema checks or fills in when the statement writes.
 */
export type AuthorizationOrigin = 'statement' | 'schema';

/**
 * One question the planner asks a statement's {@link Authorizer} while it plans the statement.
 * Every relation and function a plan could reach is resolved by name at plan time, and each
 * resolution asks first, so a statement that plans without a refusal can reach nothing else.
 */
export type AuthorizationRequest =
	/** A top-level statement of the kind given, such as `select`, `insert` or `createTable`. */
	| { readonly action: 'statement'; readonly statement: AST.Statement['type'] }
	/** Reading a table, view or maintained table. */
	| { readonly action: 'read'; readonly schema: string; readonly name: string; readonly origin: AuthorizationOrigin }
	/** Writing a table, or a view written through. */
	| { readonly action: 'insert' | 'update' | 'delete'; readonly schema: string; readonly name: string; readonly origin: AuthorizationOrigin }
	/**
	 * Calling a function: scalar, aggregate, window or table-valued, its name in lower case. A function can read the
	 * catalog or run SQL of its own (`schema()`, `table_info()`, `explain()`), and what it does
	 * there is not asked about, so an authorizer allows functions by name.
	 */
	| { readonly action: 'function'; readonly name: string; readonly numArgs: number; readonly origin: AuthorizationOrigin };

/**
 * Decides whether a statement may reach what a {@link AuthorizationRequest} names. Return
 * `false` to refuse: preparing or running the statement then fails with an
 * {@link AuthorizationError}. Called while the statement is planned, which happens again
 * whenever the schema changes, so it must answer the same way each time it is asked the same
 * question. It must not run SQL on the database being planned.
 */
export type Authorizer = (request: AuthorizationRequest) => boolean;

/** A statement's {@link Authorizer} refused something the statement would reach. */
export class AuthorizationError extends QuereusError {
	readonly request: AuthorizationRequest;

	constructor(request: AuthorizationRequest) {
		super(`Not authorized: ${describeRequest(request)}`, StatusCode.AUTH);
		this.name = 'AuthorizationError';
		this.request = request;
		Object.setPrototypeOf(this, AuthorizationError.prototype);
	}
}

/**
 * Asks the context's authorizer, if it has one, about a relation or function this context is
 * resolving, and throws {@link AuthorizationError} on a refusal. `origin` comes from the
 * context: `schema` inside a schema-authored expression, else `statement`.
 */
export function authorizeObject(ctx: PlanningContext, request: DistributiveOmit<Exclude<AuthorizationRequest, { action: 'statement' }>, 'origin'>): void {
	if (!ctx.authorizer) return;
	const origin = ctx.authorizationOrigin ?? 'statement';
	// SQL function names are case-insensitive, and the registries keep different spellings.
	const named = request.action === 'function' ? { ...request, name: request.name.toLowerCase() } : request;
	authorize(ctx, { ...named, origin } as AuthorizationRequest);
}

/** Asks the context's authorizer, if it has one, whether a top-level statement of this kind may run. */
export function authorizeStatement(ctx: PlanningContext, statement: AST.Statement): void {
	if (!ctx.authorizer) return;
	authorize(ctx, { action: 'statement', statement: statement.type });
}

function authorize(ctx: PlanningContext, request: AuthorizationRequest): void {
	if (!ctx.authorizer!(request)) throw new AuthorizationError(request);
}

function describeRequest(request: AuthorizationRequest): string {
	switch (request.action) {
		case 'statement': return `${request.statement} statement`;
		case 'function': return `function ${request.name}/${request.numArgs}`;
		default: return `${request.action} ${request.schema}.${request.name}`;
	}
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
