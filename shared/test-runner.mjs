import assert from 'assert';
import {
  validateUpdateSections,
  getDeadlineStatus,
  DEFAULT_APP_TIMEZONE,
  CUTOFF_HOUR,
  CUTOFF_MINUTE,
  COMPANY_REPORT_TO,
  COMPANY_REPORT_CC,
} from './validation.ts';
import { prepareDailyReports } from '../backend/api/src/reports.ts';
import { upsertEmployee, signJwt, ADMIN_GITHUB_USERNAME } from '../backend/api/src/auth.ts';
import worker from '../backend/api/src/index.ts';
import { CAREER_LEVELS, isCareerLevel, isManagerRole } from './types.ts';

console.log('--- Running EMS Unit Tests ---');

// 1. Test validation logic
console.log('Testing validateUpdateSections...');
const emptyResult = validateUpdateSections({});
assert.strictEqual(emptyResult.valid, false, 'Empty payload should be invalid');
assert.strictEqual(emptyResult.errors.length, 1, "Should require Today's Tasks");

const validResult = validateUpdateSections({
  todaysTasks: ['Complete circuit floorplan', 'Timing closure'],
  suddenTasks: ['Debug clock jitter'],
  blockers: [],
  plansGoingForward: ['Run DRC checks'],
});
assert.strictEqual(validResult.valid, true, 'Valid payload should pass');
assert.strictEqual(validResult.sanitized.todaysTasks.length, 2);
assert.strictEqual(validResult.sanitized.suddenTasks.length, 1);
assert.strictEqual(validResult.sanitized.blockers.length, 0);
assert.strictEqual(validResult.sanitized.plansGoingForward.length, 1);

// 2. Test Deadline Status logic
console.log('Testing getDeadlineStatus...');
// Midday test (e.g., 2:00 PM Asia/Dhaka)
const midday = new Date('2026-10-18T08:00:00Z'); // 14:00 in UTC+6
const middayStatus = getDeadlineStatus(midday, 'Asia/Dhaka');
assert.strictEqual(middayStatus.isLocked, false, 'Midday should not be locked');
assert.ok(middayStatus.remainingSeconds > 0, 'Remaining seconds should be positive');

// Past cutoff test (e.g., 11:35 PM Asia/Dhaka)
const pastCutoff = new Date('2026-10-18T17:35:00Z'); // 23:35 in UTC+6
const pastStatus = getDeadlineStatus(pastCutoff, 'Asia/Dhaka');
assert.strictEqual(pastStatus.isLocked, true, '23:35 should be locked');
assert.strictEqual(pastStatus.remainingSeconds, 0, 'Remaining seconds should be 0 when locked');

// 3. Test Recipients configuration
console.log('Testing Company Report recipients...');
assert.strictEqual(COMPANY_REPORT_TO, 'foez.ahmed@adnsemicon.com');
assert.ok(COMPANY_REPORT_CC.includes('mohiuddin.reyad@adnsemicon.com'));
assert.ok(COMPANY_REPORT_CC.includes('farhan.efty@adnsemicon.com'));

// 4. Career level definitions and validation
console.log('Testing career levels...');
assert.deepStrictEqual(
  CAREER_LEVELS.map(level => level.value),
  ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8', 'E9', 'E10', 'E11', 'E12']
);
assert.strictEqual(isCareerLevel('E12'), true);
assert.strictEqual(isCareerLevel('E13'), false);

// 4b. Manager role helper (admin is also a manager)
console.log('Testing manager role checks...');
assert.strictEqual(isManagerRole('manager'), true);
assert.strictEqual(isManagerRole('admin'), true);
assert.strictEqual(isManagerRole('employee'), false);
assert.strictEqual(isManagerRole(null), false);
assert.strictEqual(isManagerRole(undefined), false);

// 5. OAuth refreshes should preserve the administrator-managed employee name
console.log('Testing employee display-name preservation...');
const existingProfile = {
  id: 'emp-1',
  github_id: 'github-1',
  github_username: 'employee',
  name: 'Preferred Display Name',
  email: 'old@example.com',
  official_email: 'employee@adnsemicon.com',
  avatar_url: 'https://example.com/old-avatar.png',
  team_id: null,
  role: 'employee',
  approval_status: 'approved',
  level: 'E4',
  created_at: '2026-01-01T00:00:00.000Z',
  manager_name: null,
};
let employeeUpdateQuery = '';
const employeeDb = {
  prepare(query) {
    if (query.startsWith('SELECT e.*')) {
      return { bind: () => ({ first: async () => existingProfile }) };
    }
    employeeUpdateQuery = query;
    return { bind: () => ({ run: async () => ({ success: true }) }) };
  },
};
const refreshedEmployee = await upsertEmployee(employeeDb, {
  id: 'github-1',
  login: 'employee',
  name: 'GitHub Account Name',
  email: 'new@example.com',
  avatar_url: 'https://example.com/new-avatar.png',
});
assert.strictEqual(refreshedEmployee.name, 'Preferred Display Name');
assert.strictEqual(/\bname\s*=/.test(employeeUpdateQuery), false, 'OAuth refresh must not overwrite the display name');

// 6. Empty report dates should not prepare any emails
console.log('Testing empty daily report batches...');
const emptyReportQueries = [];
const emptyReportDb = {
  prepare(query) {
    emptyReportQueries.push(query);
    return {
      bind() {
        return {
          run: async () => ({ success: true }),
          all: async () => ({ results: [] }),
        };
      },
    };
  },
};
const emptyBatch = await prepareDailyReports(
  emptyReportDb,
  '2020-01-01',
  'Asia/Dhaka',
  { DEV_SIGN_IN_ENABLED: 'false' }
);
assert.deepStrictEqual(emptyBatch.emailsToSend, [], 'An empty date should not generate emails');
assert.strictEqual(
  emptyReportQueries.some(query => query.includes('report_deliveries')),
  false,
  'An empty date should not create report delivery records'
);

// 7. Admin acts as a manager (can view own team and be assigned as a reporting manager)
console.log('Testing admin manager capabilities...');
const jwtSecret = 'test-secret';
const adminToken = await signJwt(
  {
    userId: 'emp-admin',
    githubId: 'gh-admin',
    githubUsername: ADMIN_GITHUB_USERNAME,
    name: 'Foez Ahmed',
    email: 'foez@example.com',
    role: 'admin',
    exp: Math.floor(Date.now() / 1000) + 3600,
  },
  jwtSecret
);

let updatedTeamParams = null;
const adminManagerDb = {
  prepare(query) {
    return {
      bind(...params) {
        return {
          first: async () => {
            if (query.includes('SELECT approval_status FROM employees')) {
              return { approval_status: 'approved' };
            }
            if (query.includes('SELECT github_username, role, level FROM employees')) {
              return { github_username: ADMIN_GITHUB_USERNAME, role: 'admin', level: 'E12' };
            }
            if (query.includes('SELECT github_username, role FROM employees')) {
              return { github_username: ADMIN_GITHUB_USERNAME, role: 'admin' };
            }
            if (query.includes('SELECT github_username FROM employees WHERE id = ?')) {
              return { github_username: params[0] === 'emp-admin' ? ADMIN_GITHUB_USERNAME : 'dev-user' };
            }
            if (query.includes('SELECT id, name, github_username, email, official_email, role')) {
              return {
                id: 'emp-admin',
                name: 'Foez Ahmed',
                github_username: ADMIN_GITHUB_USERNAME,
                email: 'foez@example.com',
                official_email: 'foez.ahmed@adnsemicon.com',
                role: 'admin',
              };
            }
            if (query.includes('FROM teams')) {
              return {
                id: 'team-software',
                name: 'Foez Ahmed',
                manager_name: 'Foez Ahmed',
                manager_email: 'foez.ahmed@adnsemicon.com',
                manager_github_username: ADMIN_GITHUB_USERNAME,
                created_at: '2026-01-01T00:00:00.000Z',
              };
            }
            if (query.includes('SELECT name, email, official_email FROM employees')) {
              return {
                name: 'Foez Ahmed Updated',
                email: 'foez@example.com',
                official_email: 'foez.ahmed@adnsemicon.com',
              };
            }
            if (query.includes('SELECT e.*, t.manager_github_username')) {
              return {
                id: params[0],
                github_id: 'gh-dev',
                github_username: params[0] === 'emp-admin' ? ADMIN_GITHUB_USERNAME : 'dev-user',
                name: params[0] === 'emp-admin' ? 'Foez Ahmed Updated' : 'Dev User',
                email: 'dev@example.com',
                official_email: null,
                avatar_url: '',
                team_id: params[0] === 'emp-admin' ? null : 'team-software',
                manager_github_username: params[0] === 'emp-admin' ? null : ADMIN_GITHUB_USERNAME,
                level: params[0] === 'emp-admin' ? 'E12' : 'E5',
                role: params[0] === 'emp-admin' ? 'admin' : 'employee',
                approval_status: 'approved',
                created_at: '2026-01-01T00:00:00.000Z',
                updated_at: '2026-01-01T00:00:00.000Z',
              };
            }
            return null;
          },
          all: async () => ({
            results: [
              {
                employee_id: 'emp-dev',
                employee_name: 'Dev User',
                github_username: 'dev-user',
                date: '2026-10-18',
                status: 'submitted',
                todays_tasks: '["Ship feature"]',
                sudden_tasks: '[]',
                blockers: '[]',
                plans_going_forward: '[]',
              },
            ],
          }),
          run: async () => {
            if (query.includes('UPDATE teams')) {
              updatedTeamParams = params;
            }
            return { success: true, meta: { changes: 1 } };
          },
        };
      },
    };
  },
};

const adminTeamResponse = await worker.fetch(
  new Request('https://ems.example.com/api/teams', {
    method: 'GET',
    headers: { Authorization: `Bearer ${adminToken}` },
  }),
  { DB: adminManagerDb, JWT_SECRET: jwtSecret },
  {}
);
assert.strictEqual(adminTeamResponse.status, 200, 'Admin should be allowed to view their own team');
const adminTeamBody = await adminTeamResponse.json();
assert.strictEqual(adminTeamBody.team.managerGithubUsername, ADMIN_GITHUB_USERNAME);
assert.strictEqual(adminTeamBody.members.length, 1);

const assignAdminAsManagerResponse = await worker.fetch(
  new Request('https://ems.example.com/api/admin/employees/emp-dev', {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: 'Dev User',
      officialEmail: null,
      managerGithubUsername: ADMIN_GITHUB_USERNAME,
      role: 'employee',
      level: 'E5',
    }),
  }),
  { DB: adminManagerDb, JWT_SECRET: jwtSecret },
  {}
);
assert.strictEqual(assignAdminAsManagerResponse.status, 200, 'Admin should be assignable as a reporting manager');

updatedTeamParams = null;
const updateAdminProfileResponse = await worker.fetch(
  new Request('https://ems.example.com/api/admin/employees/emp-admin', {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: 'Foez Ahmed Updated',
      officialEmail: 'foez.ahmed@adnsemicon.com',
      managerGithubUsername: null,
      role: 'admin',
      level: 'E12',
    }),
  }),
  { DB: adminManagerDb, JWT_SECRET: jwtSecret },
  {}
);
assert.strictEqual(updateAdminProfileResponse.status, 200);
assert.deepStrictEqual(
  updatedTeamParams,
  ['Foez Ahmed Updated', 'Foez Ahmed Updated', 'foez.ahmed@adnsemicon.com', ADMIN_GITHUB_USERNAME],
  'Updating the admin profile should sync their team manager metadata'
);

console.log('All EMS unit tests passed successfully!');
