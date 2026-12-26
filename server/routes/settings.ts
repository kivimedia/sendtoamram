import { FastifyInstance } from "fastify";
import { z } from "zod";
import { store } from "../store";
import {
  addMailSupplier, ensureMailSchema, loadMailRules, removeMailSupplier,
} from "../services/mail-suppliers";
import { pool } from "../db";

const businessParamsSchema = z.object({
  businessId: z.string().min(1),
});

const inboxParamsSchema = z.object({
  businessId: z.string().min(1),
  inboxId: z.string().min(1),
});

const accountPayloadSchema = z.object({
  fullName: z.string().optional(),
  email: z.string().email().optional(),
  phone: z.string().nullable().optional(),
  businessName: z.string().optional(),
  preferredLanguage: z.string().optional(),
  currency: z.string().optional(),
});

const accountantPayloadSchema = z.object({
  name: z.string().optional(),
  email: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  firmName: z.string().nullable().optional(),
  monthlyDeliveryDay: z.number().int().min(1).max(28).optional(),
  autoMonthlyDelivery: z.boolean().optional(),
});

const mailSupplierPayloadSchema = z.object({
  sender: z.string().min(3).max(200),
  label: z.string().max(120).optional(),
});

const mailSupplierParamsSchema = z.object({
  businessId: z.string().min(1),
  supplierId: z.string().uuid(),
});

const taxNumberPayloadSchema = z.object({ taxNumber: z.string().trim().regex(/^(\d{8,9})?$/) });

export async function registerSettingsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/settings/:businessId", async (request) => {
    const { businessId } = businessParamsSchema.parse(request.params);
    return store.getSettings(businessId);
  });

  app.patch("/settings/:businessId/account", async (request) => {
    const { businessId } = businessParamsSchema.parse(request.params);
    const payload = accountPayloadSchema.parse(request.body);
    return store.updateAccountSettings({
      businessId,
      ...payload,
    });
  });

  app.patch("/settings/:businessId/accountant", async (request) => {
    const { businessId } = businessParamsSchema.parse(request.params);
    const payload = accountantPayloadSchema.parse(request.body);
    return store.updateAccountantSettings({
      businessId,
      ...payload,
    });
  });

  // The suppliers whose mailed bills are taken without asking. Accounts that read their whole
  // mailbox get { on: false } and see nothing of this.
  const mailRules = async (businessId: string) => {
    const rules = await loadMailRules(businessId);
    return rules
      ? { on: true, since: rules.since.toISOString(), taxNumber: rules.taxNumber, suppliers: rules.suppliers }
      : { on: false, since: null, taxNumber: null, suppliers: [] };
  };

  app.get("/settings/:businessId/mail-suppliers", async (request) => {
    const { businessId } = businessParamsSchema.parse(request.params);
    return mailRules(businessId);
  });

  app.post("/settings/:businessId/mail-suppliers", async (request) => {
    const { businessId } = businessParamsSchema.parse(request.params);
    const { sender, label } = mailSupplierPayloadSchema.parse(request.body);
    await addMailSupplier(businessId, { sender: sender!, label });
    return mailRules(businessId);
  });

  app.delete("/settings/:businessId/mail-suppliers/:supplierId", async (request) => {
    const { businessId, supplierId } = mailSupplierParamsSchema.parse(request.params);
    await removeMailSupplier(businessId, supplierId);
    return mailRules(businessId);
  });

  app.patch("/settings/:businessId/tax-number", async (request) => {
    const { businessId } = businessParamsSchema.parse(request.params);
    const { taxNumber } = taxNumberPayloadSchema.parse(request.body);
    await ensureMailSchema();
    await pool.query(`UPDATE businesses SET tax_number = $2 WHERE id = $1`, [businessId, taxNumber || null]);
    return mailRules(businessId);
  });

  app.delete("/settings/:businessId/inboxes/:inboxId", async (request) => {
    const { businessId, inboxId } = inboxParamsSchema.parse(request.params);
    return store.disconnectInbox({ businessId, inboxId });
  });
}
