import type { Request, Response } from 'express'
import { z } from 'zod'
import { currentUser } from '../middleware/auth.js'
import * as featureService from '../services/feature.service.js'
import { ok } from '../utils/respond.js'
import { idParams } from '../validators/common.js'

const packageBody = z.object({
  name: z.string().trim().min(2).max(60),
  description: z.string().trim().max(300).optional(),
  days: z.number().int().min(1).max(365),
  priceMinor: z.number().int().min(1),
  currency: z.string().length(3).toUpperCase(),
  isActive: z.boolean().optional(),
})

// Partner -------------------------------------------------------------------

export async function partnerOverview(req: Request, res: Response) {
  ok(res, await featureService.partnerOverview(currentUser(req)))
}

export async function checkout(req: Request, res: Response) {
  const body = z.object({ businessId: z.string().min(1), packageId: z.string().min(1), client: z.enum(['web', 'app']).optional() }).parse(req.body)
  ok(res, await featureService.checkout(body, currentUser(req)), 201)
}

export async function purchaseStatus(req: Request, res: Response) {
  ok(res, await featureService.purchaseStatus(idParams.parse(req.params).id, currentUser(req)))
}

// Super admin ---------------------------------------------------------------

export async function adminOverview(_req: Request, res: Response) {
  ok(res, await featureService.adminOverview())
}

export async function createPackage(req: Request, res: Response) {
  ok(res, await featureService.createPackage(packageBody.parse(req.body), currentUser(req)), 201)
}

export async function updatePackage(req: Request, res: Response) {
  ok(res, await featureService.updatePackage(idParams.parse(req.params).id, packageBody.partial().parse(req.body), currentUser(req)))
}

export async function grant(req: Request, res: Response) {
  const { days } = z.object({ days: z.number().int().min(1).max(365) }).parse(req.body)
  ok(res, await featureService.grant(idParams.parse(req.params).id, days, currentUser(req)))
}

export async function revoke(req: Request, res: Response) {
  ok(res, await featureService.revoke(idParams.parse(req.params).id, currentUser(req)))
}
