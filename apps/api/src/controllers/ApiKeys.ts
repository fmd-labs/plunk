import {Controller, Delete, Get, Middleware, Post} from '@overnightjs/core';
import {ScopedApiKeySchemas, UtilitySchemas} from '@plunk/shared';
import type {NextFunction, Request, Response} from 'express';

import {requireAuth, requireEmailVerified} from '../middleware/auth.js';
import {sessionUserId} from '../middleware/authContext.js';
import {dashboardOnly} from '../middleware/permissions.js';
import {MembershipService} from '../services/MembershipService.js';
import {MfaService} from '../services/MfaService.js';
import {ScopedApiKeyService} from '../services/ScopedApiKeyService.js';
import {CatchAsync} from '../utils/asyncHandler.js';

async function authorizeChange(req: Request, res: Response) {
  const userId = sessionUserId(res);
  await MembershipService.requireAdminAccess(userId, res.locals.auth.projectId);
  await MfaService.requireRecentStepUp(req, userId);
}

/** Scoped API keys of the authenticated project (fork D37): every member sees them, admins create and revoke. */
@Controller('api-keys')
export class ApiKeys {
  /**
   * GET /api-keys
   * The project's keys, revoked ones included, without secrets
   */
  @Get('')
  @Middleware([requireAuth, dashboardOnly, requireEmailVerified])
  @CatchAsync
  public async list(req: Request, res: Response, _next: NextFunction) {
    return res.status(200).json(await ScopedApiKeyService.list(res.locals.auth.projectId));
  }

  /**
   * POST /api-keys
   * Create a key: `{ name, scopes }`. The response holds its secret, shown this once.
   */
  @Post('')
  @Middleware([requireAuth, dashboardOnly, requireEmailVerified])
  @CatchAsync
  public async create(req: Request, res: Response, _next: NextFunction) {
    await authorizeChange(req, res);
    const input = ScopedApiKeySchemas.create.parse(req.body);

    return res.status(201).json(await ScopedApiKeyService.create(res.locals.auth.projectId, input));
  }

  /**
   * DELETE /api-keys/:id
   * Revoke a key: its next request is refused. It stays listed, for the campaigns and templates it names.
   */
  @Delete(':id')
  @Middleware([requireAuth, dashboardOnly, requireEmailVerified])
  @CatchAsync
  public async revoke(req: Request, res: Response, _next: NextFunction) {
    await authorizeChange(req, res);
    const {id} = UtilitySchemas.id.parse(req.params);

    return res.status(200).json(await ScopedApiKeyService.revoke(res.locals.auth.projectId, id));
  }
}
