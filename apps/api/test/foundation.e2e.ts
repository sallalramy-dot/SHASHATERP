import request from 'supertest';
import { DeliveryWorker } from '../src/modules/notifications/delivery-worker';
import { SequencesService } from '../src/modules/organization/sequences.service';
import { as, createUser, setup, teardown, TestContext } from './helpers';

describe('platform foundation (e2e)', () => {
  let t: TestContext;

  beforeAll(async () => {
    t = await setup();
    await createUser(t, 'staff@test.local', ['employee']);
    await createUser(t, 'companyadmin@test.local', ['system_admin']); // company-scoped admin
  });
  afterAll(() => teardown(t));

  describe('authentication', () => {
    it('serves health checks without a token', async () => {
      await request(t.app.getHttpServer()).get('/health/ready').expect(200, { status: 'ok' });
    });

    it('publishes the sign-in settings the web app needs', async () => {
      const res = await request(t.app.getHttpServer()).get('/api/v1/auth/config').expect(200);
      expect(res.body).toEqual({ mode: 'dev' });
    });

    it('rejects missing and forged tokens', async () => {
      const server = t.app.getHttpServer();
      await request(server).get('/api/v1/auth/me').expect(401);
      await request(server)
        .get('/api/v1/auth/me')
        .set('authorization', 'Bearer not-a-jwt')
        .expect(401);
    });

    it('refuses deactivated users', async () => {
      const id = await createUser(t, 'leaver@test.local', ['employee']);
      const api = await as(t, 'leaver@test.local', null);
      await api.get('/auth/me').expect(200);
      await t.db.updateTable('users').set({ status: 'inactive' }).where('id', '=', id).execute();
      await api.get('/auth/me').expect(403);
    });

    it('returns the user with their companies and permissions', async () => {
      const res = await (await as(t, 'staff@test.local', null)).get('/auth/me').expect(200);
      expect(res.body.user.email).toBe('staff@test.local');
      expect(res.body.companies).toHaveLength(1);
      expect(res.body.companies[0].permissions).toContain('approvals.requests.submit');
      expect(res.body.companies[0].permissions).not.toContain('iam.users.manage');
    });
  });

  describe('authorization', () => {
    it('requires a company for company-scoped routes', async () => {
      await (await as(t, 'admin@test.local', null)).get('/users').expect(400);
      await (await as(t, 'admin@test.local', 'not-a-uuid')).get('/users').expect(400);
      await (
        await as(t, 'admin@test.local', '00000000-0000-4000-8000-000000000000')
      )
        .get('/users')
        .expect(403);
    });

    it('denies actions without the permission', async () => {
      const staff = await as(t, 'staff@test.local');
      await staff.get('/users').expect(403);
      await staff.post('/users').send({ email: 'x@test.local', displayName: 'X' }).expect(403);
      await staff.get('/audit').expect(403);
    });

    it('denies access to a company the user has no role in', async () => {
      const admin = await as(t, 'admin@test.local');
      const other = await admin
        .post('/companies')
        .send({ code: 'SHASHAT-KSA', legalName: 'SHASHAT KSA', country: 'SA', baseCurrency: 'SAR' })
        .expect(201);
      await (await as(t, 'staff@test.local', other.body.id)).get('/company').expect(403);
      // Group-wide admin reaches it.
      await (await as(t, 'admin@test.local', other.body.id)).get('/company').expect(200);
    });

    it('keeps group-level powers with group-level administrators', async () => {
      const companyAdmin = await as(t, 'companyadmin@test.local');
      const staffId = (
        await t.db
          .selectFrom('users')
          .select('id')
          .where('email', '=', 'staff@test.local')
          .executeTakeFirstOrThrow()
      ).id;
      await companyAdmin
        .post(`/users/${staffId}/roles`)
        .send({ roleId: t.roleIds.ceo, scope: 'group' })
        .expect(403);
      await companyAdmin
        .post('/roles')
        .send({ code: 'auditor', name: 'Auditor', permissions: ['audit.read'] })
        .expect(403);
      await companyAdmin.post('/companies').send({ code: 'NEWCO', legalName: 'NewCo' }).expect(403);
      // ...but can grant company roles.
      const res = await companyAdmin
        .post(`/users/${staffId}/roles`)
        .send({ roleId: t.roleIds.manager })
        .expect(201);
      expect(res.body.roles.map((r: { code: string }) => r.code)).toContain('manager');
    });
  });

  describe('users and roles', () => {
    it('creates users, rejects duplicate emails and audits the change', async () => {
      const admin = await as(t, 'admin@test.local');
      const res = await admin
        .post('/users')
        .send({ email: 'New.Person@test.local', displayName: 'New Person', jobTitle: 'Estimator' })
        .expect(201);
      await admin
        .post('/users')
        .send({ email: 'new.person@TEST.local', displayName: 'Dup' })
        .expect(409);
      const audit = await admin.get(`/audit?entityType=user&entityId=${res.body.id}`).expect(200);
      expect(audit.body[0]).toMatchObject({
        action: 'user.created',
        actor_name: 'ERP Administrator',
      });
    });

    it('refuses reporting loops', async () => {
      const admin = await as(t, 'admin@test.local');
      const a = (
        await admin.post('/users').send({ email: 'a@test.local', displayName: 'A' }).expect(201)
      ).body.id;
      const b = (
        await admin
          .post('/users')
          .send({ email: 'b@test.local', displayName: 'B', managerId: a })
          .expect(201)
      ).body.id;
      await admin.patch(`/users/${a}`).send({ managerId: b }).expect(400);
      await admin.patch(`/users/${a}`).send({ managerId: a }).expect(400);
    });

    it('manages custom roles with known permissions only', async () => {
      const admin = await as(t, 'admin@test.local');
      await admin
        .post('/roles')
        .send({ code: 'bad', name: 'Bad', permissions: ['nope.nope'] })
        .expect(400);
      const role = await admin
        .post('/roles')
        .send({ code: 'auditor', name: 'Auditor', permissions: ['audit.read'] })
        .expect(201);
      const updated = await admin
        .patch(`/roles/${role.body.id}`)
        .send({ permissions: ['audit.read', 'documents.read'] })
        .expect(200);
      expect(updated.body.permissions).toEqual(['audit.read', 'documents.read']);
      await admin.delete(`/roles/${t.roleIds.ceo}`).expect(400); // system role
      await admin.delete(`/roles/${role.body.id}`).expect(204);
    });
  });

  describe('organization', () => {
    it('updates company configuration and validates the UAE TRN', async () => {
      const admin = await as(t, 'admin@test.local');
      await admin.patch('/company').send({ vatTrn: '12345' }).expect(400);
      const res = await admin
        .patch('/company')
        .send({ vatTrn: '100123456700003', legalNameAr: 'شاشات' })
        .expect(200);
      expect(res.body).toMatchObject({
        vat_trn: '100123456700003',
        legal_name_ar: 'شاشات',
        base_currency: 'AED',
        timezone: 'Asia/Dubai',
      });
    });

    it('manages sites and departments with unique codes', async () => {
      const admin = await as(t, 'admin@test.local');
      await admin
        .post('/sites')
        .send({ code: 'FAC1', name: 'Factory 1', kind: 'factory' })
        .expect(201);
      await admin.post('/sites').send({ code: 'FAC1', name: 'Again' }).expect(409);
      const eng = await admin
        .post('/departments')
        .send({ code: 'ENG', name: 'Engineering' })
        .expect(201);
      await admin
        .post('/departments')
        .send({ code: 'ENG-MECH', name: 'Mechanical', parentId: eng.body.id })
        .expect(201);
      const sites = await admin.get('/sites').expect(200);
      expect(sites.body.map((s: { code: string }) => s.code)).toEqual(['FAC1', 'HQ']);
    });

    it('allocates unique document numbers under concurrency', async () => {
      const sequences = t.app.get(SequencesService);
      const at = new Date('2026-06-01T08:00:00Z');
      const numbers = await Promise.all(
        Array.from({ length: 20 }, () =>
          t.db.transaction().execute((trx) => sequences.next(trx, t.companyId, 'sales_order', at)),
        ),
      );
      expect(new Set(numbers).size).toBe(20);
      expect(numbers.sort()[0]).toBe('SO-2026-000001');
      expect(numbers.sort()[19]).toBe('SO-2026-000020');
      // New year restarts the counter.
      const next = await t.db
        .transaction()
        .execute((trx) =>
          sequences.next(trx, t.companyId, 'sales_order', new Date('2027-01-02T08:00:00Z')),
        );
      expect(next).toBe('SO-2027-000001');
    });
  });

  describe('documents', () => {
    it('uploads, versions, downloads and archives a file', async () => {
      const admin = await as(t, 'admin@test.local');
      const v1 = await admin
        .post('/documents')
        .field('entityType', 'quotation')
        .field('entityId', 'Q1')
        .field('category', 'drawing')
        .attach('file', Buffer.from('drawing rev A'), {
          filename: 'GA drawing.pdf',
          contentType: 'application/pdf',
        })
        .expect(201);
      expect(v1.body).toMatchObject({ version: 1, file_name: 'GA drawing.pdf', size_bytes: '13' });
      expect(v1.body.sha256).toMatch(/^[0-9a-f]{64}$/);

      const v2 = await admin
        .post(`/documents/keys/${v1.body.document_key}/versions`)
        .attach('file', Buffer.from('drawing rev B!'), {
          filename: 'GA drawing.pdf',
          contentType: 'application/pdf',
        })
        .expect(201);
      expect(v2.body).toMatchObject({ version: 2, entity_id: 'Q1', category: 'drawing' });

      const content = await admin
        .get(`/documents/${v1.body.id}/content`)
        .buffer(true)
        .parse((res, cb) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(200);
      expect((content.body as Buffer).toString()).toBe('drawing rev A');
      expect(content.headers['content-disposition']).toContain('GA%20drawing.pdf');

      const list = await admin.get('/documents?entityType=quotation&entityId=Q1').expect(200);
      expect(list.body).toHaveLength(2);
      await admin.delete(`/documents/${v1.body.id}`).expect(200);
      expect(
        (await admin.get('/documents?entityType=quotation&entityId=Q1').expect(200)).body,
      ).toHaveLength(1);
    });

    it('blocks executable uploads and requests without a file', async () => {
      const admin = await as(t, 'admin@test.local');
      await admin
        .post('/documents')
        .field('entityType', 'quotation')
        .field('entityId', 'Q1')
        .attach('file', Buffer.from('MZ'), { filename: 'tool.exe' })
        .expect(400);
      await admin
        .post('/documents')
        .field('entityType', 'quotation')
        .field('entityId', 'Q1')
        .expect(400);
    });
  });

  describe('notifications', () => {
    it('queues emails in the outbox and the worker sends them', async () => {
      const staffId = (
        await t.db
          .selectFrom('users')
          .select('id')
          .where('email', '=', 'staff@test.local')
          .executeTakeFirstOrThrow()
      ).id;
      const { NotificationsService } =
        await import('../src/modules/notifications/notifications.service');
      await t.app.get(NotificationsService).notify(t.db, {
        userIds: [staffId],
        companyId: t.companyId,
        type: 'test',
        title: 'Hello',
        link: '/x',
      });

      const staff = await as(t, 'staff@test.local', null);
      expect((await staff.get('/notifications/unread-count').expect(200)).body.count).toBe(1);

      const sent = await t.app.get(DeliveryWorker).tick();
      expect(sent).toBe(1);
      const delivery = await t.db
        .selectFrom('notification_deliveries')
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(delivery).toMatchObject({
        status: 'sent',
        recipient: 'staff@test.local',
        attempts: 1,
      });

      const [n] = (await staff.get('/notifications').expect(200)).body;
      await staff.post(`/notifications/${n.id}/read`).expect(204);
      expect((await staff.get('/notifications/unread-count').expect(200)).body.count).toBe(0);
    });
  });
});
