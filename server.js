'use strict';

/**
 * Rivvak Media Automation Backend Engine v2.0.0
 * Zero-dependency Node.js multi-tenant server providing:
 * - Persistent JSON store (data/store.json) with atomic .tmp+rename & .bak recovery
 * - Dark-obsidian HTML status dashboard & /api/health endpoint
 * - Public lead intake (/api/public/lead) with sliding-window rate limiter, honeypot, Resend/SMTP alerts & auto-reply
 * - Strict CORS & constant-time Bearer token isolation (Admin vs Client accessCode)
 * - RFC-4180 PushPress Grow CSV migration & deduplication (Contacts & Opportunities)
 * - Live channel dispatchers via native fetch / TLS SMTP & IMAP inbox summary with honest dry-run mode
 * - Inbound webhooks (Twilio SMS, Meta IG DM verify + events, Google Business Profile reviews, Stripe HMAC-SHA256)
 * - Idempotent 24/7 workflow scheduler (24h/2h bookings, birthdays, 7/14/30d retention, due posts, 3d retainer reminders)
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const url = require('url');
const querystring = require('querystring');
const tls = require('tls');
const net = require('net');
const opsEngine = require('./ops-engine');
const opsUi = require('./ops-ui');

const SERVICE_NAME = 'rivvak-automation-backend';
const BRAND_NAME = 'Rivvak Media';
const SERVICE_VERSION = '2.0.0';
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_PUBLIC_LEADS = 500;
const MAX_STRIPE_EVENTS = 200;
const LEAD_RATE_WINDOW_MS = 10 * 60 * 1000;
const LEAD_RATE_MAX_REQUESTS = 10;
const TRACK_RATE_WINDOW_MS = 60 * 1000;
const TRACK_RATE_MAX_REQUESTS = 120;
const MAX_ANALYTICS_DAYS = 180;
const MAX_ANALYTICS_DAILY_IDS = 2000;
const ANALYTICS_CACHE_TTL_MS = 5 * 60 * 1000;
const VALID_LEAD_STATUSES = new Set(['new', 'contacted', 'qualified', 'won', 'archived']);
const HANDLED_STRIPE_EVENTS = new Set([
  'checkout.session.completed',
  'invoice.paid',
  'invoice.payment_failed',
  'customer.subscription.deleted',
]);

const CANONICAL_STAGES = [
  'New Lead',
  'In Discussion',
  'Tour / Trial',
  'Booked',
  'Active Member',
  'Nurture',
];

/**
 * Parse a .env file into a key/value object without mutating process.env.
 * @param {string} envPath
 * @returns {Record<string, string>}
 */
function parseDotEnvFile(envPath = path.join(__dirname, '.env')) {
  const parsed = {};
  if (!fs.existsSync(envPath)) return parsed;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key) parsed[key] = val;
  }
  return parsed;
}

/**
 * Load .env file into process.env without overriding existing variables.
 * @param {string} envPath
 * @returns {Record<string, string>}
 */
function loadDotEnv(envPath = path.join(__dirname, '.env')) {
  const parsed = parseDotEnvFile(envPath);
  for (const [key, val] of Object.entries(parsed)) {
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
  // Also load .env.local if present (in __dirname or parent directory)
  const localCandidates = [
    path.join(__dirname, '.env.local'),
    path.join(__dirname, '..', '.env.local'),
  ];
  for (const localPath of localCandidates) {
    if (fs.existsSync(localPath)) {
      const localParsed = parseDotEnvFile(localPath);
      for (const [key, val] of Object.entries(localParsed)) {
        if (!(key in process.env)) {
          process.env[key] = val;
        }
        if (!(key in parsed)) {
          parsed[key] = val;
        }
      }
    }
  }
  return parsed;
}

/**
 * Build the default seeded multi-tenant store.
 * @param {object} env
 * @returns {object}
 */
function createDefaultStore(env = process.env) {
  const now = new Date();
  const nowIso = now.toISOString();
  const plusHours = (h) => new Date(now.getTime() + h * 3600000).toISOString();
  const minusDays = (d) => new Date(now.getTime() - d * 86400000).toISOString().slice(0, 10);

  return {
    version: 2,
    updatedAt: nowIso,
    settings: {
      agencyName: 'Rivvak Media',
      agencyEmail: 'connect@rivvak.com',
      globalWebhookUrl: env.WEBHOOK_URL || '',
    },
    adminState: {
      eoyTargetClients: 4,
      lastSyncedAt: nowIso,
    },
    clients: {
      'clean-results': {
        slug: 'clean-results',
        id: 'c_clean_results',
        business: 'Clean Results — House of Fitness',
        owner: 'Bobby',
        phone: '(561) 324-2189',
        email: 'connect@rivvak.com',
        location: 'West Palm Beach, FL',
        accessCode: 'CLEAN-2026',
        assignedDemos: ['/demo/gym'],
        customUrl: 'https://rivvak.com/demo/gym',
        webhookUrl: '',
        twilioNumber: env.TWILIO_FROM_NUMBER || '',
        igUserId: env.META_IG_USER_ID || '',
        modules: {
          analytics: { enabled: true, mode: 'self', label: 'Website & Analytics' },
          ads: { enabled: true, mode: 'managed', label: 'Meta Ad Manager' },
          calendars: { enabled: true, mode: 'self', label: 'Calendars & Bookings' },
          workflows: { enabled: true, mode: 'managed', label: 'Workflows & Email/SMS' },
          contacts: { enabled: true, mode: 'self', label: 'Contacts (CRM)' },
          inbox: { enabled: true, mode: 'self', label: 'Conversations (Inbox)' },
          opportunities: { enabled: true, mode: 'self', label: 'Opportunities (Funnel)' },
          marketing: { enabled: true, mode: 'self', label: 'Marketing Extras' },
        },
        campaigns: [
          {
            id: 'cmp_cr_bbb',
            name: 'CleanResults_ "Body by Bobby!"',
            platform: 'Meta Ads (IG & FB Video)',
            status: 'Active',
            managedBy: 'Rivvak Media',
            targetLocations: ['West Palm Beach, FL', 'Wellington, FL', 'Jupiter, FL', 'Palm Beach Gardens, FL'],
            objective: 'Lead Generation & 1-on-1 Facility Tours',
            dailyBudget: 45,
            spend: 1240,
            leads: 48,
            cpl: 25.83,
          },
          {
            id: 'cmp_cr_retarget',
            name: 'Clean Results 7-Day Pass Retargeting',
            platform: 'Meta Ads (Reels & Stories)',
            status: 'Active',
            managedBy: 'Rivvak Media',
            targetLocations: ['West Palm Beach, FL', 'Palm Beach County, FL'],
            objective: 'Trial Pass & Assessment Bookings',
            dailyBudget: 25,
            spend: 420,
            leads: 19,
            cpl: 22.11,
          },
        ],
        leadSources: [
          { name: 'Meta Ads — CleanResults_ "Body by Bobby!"', count: 48, conversionPct: 31 },
          { name: 'Google Search & Maps GBP', count: 29, conversionPct: 38 },
          { name: 'Instagram Organic & Reels', count: 22, conversionPct: 24 },
          { name: 'Website 4K Floor Tour', count: 18, conversionPct: 44 },
          { name: 'Walk-In / Member Referral', count: 14, conversionPct: 57 },
        ],
        bookings: [
          {
            id: 'bk_cr_1',
            leadName: 'Marcus Vance',
            phone: '+15615550114',
            email: 'marcus.vance@example.com',
            sessionType: '1-on-1 Facility Tour & Body-Comp Assessment',
            staff: 'Bobby',
            scheduledAt: plusHours(20),
            status: 'Tour Scheduled',
            notes: 'Interested in Body by Bobby 12-week strength program.',
          },
          {
            id: 'bk_cr_2',
            leadName: 'Elena Rostova',
            phone: '+15615550132',
            email: 'elena.r@example.com',
            sessionType: 'Personal Training Intro Consult',
            staff: 'Bobby',
            scheduledAt: plusHours(36),
            status: 'Confirmed',
            notes: 'Lower back mobility focus; requested morning slot.',
          },
          {
            id: 'bk_cr_3',
            leadName: 'Devon Brooks',
            phone: '+15615550178',
            email: 'devon.b@example.com',
            sessionType: '7-Day VIP Trial Kickoff',
            staff: 'Coach Alex',
            scheduledAt: plusHours(60),
            status: 'Confirmed',
            notes: 'Coming from Wellington after Meta video ad.',
          },
          {
            id: 'bk_cr_4',
            leadName: 'Tessa Miller',
            phone: '+15615550195',
            email: 'tessa.miller@example.com',
            sessionType: 'Athlete Conditioning Evaluation',
            staff: 'Bobby',
            scheduledAt: minusDays(2) + 'T15:00:00.000Z',
            status: 'Completed',
            notes: 'Signed up for 3x/week hybrid coaching.',
          },
        ],
        workflows: [
          {
            id: 'wf_speed_to_lead',
            name: 'New Lead Speed-to-Lead SMS (<60s)',
            trigger: 'new_lead',
            delayMinutes: 1,
            channel: 'SMS',
            active: true,
            managedBy: 'Rivvak Media',
            template:
              'Hey {{firstName}}, Bobby from Clean Results House of Fitness here! Saw you checked out our Body by Bobby program. Want to swing by this week for a quick 1-on-1 tour?',
            smsScript:
              'Hey {{firstName}}, Bobby from Clean Results House of Fitness here! Saw you checked out our Body by Bobby program. Want to swing by this week for a quick 1-on-1 tour?',
            emailSubject: 'Welcome to Clean Results — House of Fitness, {{firstName}}!',
            emailHeaders: {
              'X-Entity-Ref-ID': 'clean-results-speed-to-lead',
              'List-Unsubscribe': '<mailto:connect@rivvak.com?subject=unsubscribe>',
            },
            emailTemplate:
              'Hey {{firstName}},\n\nBobby from Clean Results House of Fitness here in West Palm Beach! Saw you checked out our Body by Bobby program. We would love to host you for a 1-on-1 facility tour and movement assessment this week.\n\nReply directly to this email or call/text (561) 324-2189 to pick your slot.\n\n— Bobby\nClean Results House of Fitness',
            runCount: 48,
            lastRunAt: nowIso,
          },
          {
            id: 'wf_injury_intake',
            name: 'Injury / Health History Intake Questionnaire',
            trigger: 'tour_booked',
            delayMinutes: 5,
            channel: 'SMS',
            active: true,
            managedBy: 'Rivvak Media',
            template:
              'Before we meet at Clean Results, {{firstName}}, let Bobby know if you have any prior injuries or mobility limits so we tailor your session safely.',
            smsScript:
              'Before we meet at Clean Results, {{firstName}}, let Bobby know if you have any prior injuries or mobility limits so we tailor your session safely.',
            emailSubject: 'Clean Results Session Prep: Injury & Health History Intake',
            emailHeaders: {
              'X-Entity-Ref-ID': 'clean-results-injury-intake',
              'List-Unsubscribe': '<mailto:connect@rivvak.com?subject=unsubscribe>',
            },
            emailTemplate:
              'Hi {{firstName}},\n\nBefore we meet on the gym floor, please take a moment to reply with any prior injuries, joint surgeries, or movement limitations so Bobby and the coaching team can personalize your session safely.\n\nLooking forward to seeing you!\n\n— Clean Results Coaching Team',
            runCount: 27,
            lastRunAt: nowIso,
          },
          {
            id: 'wf_booking_reminders',
            name: '24h & 2h Session Booking Reminders',
            trigger: 'booking_reminder',
            delayMinutes: 0,
            channel: 'SMS',
            active: true,
            managedBy: 'Rivvak Media',
            reminderHours: [24, 2],
            template:
              'Reminder {{firstName}}: your {{sessionType}} at Clean Results House of Fitness is coming up at {{scheduledAt}}. Reply C to confirm!',
            smsScript:
              'Reminder {{firstName}}: your {{sessionType}} at Clean Results House of Fitness is coming up at {{scheduledAt}}. Reply C to confirm!',
            emailSubject: 'Confirmed: Your {{sessionType}} at Clean Results ({{scheduledAt}})',
            emailHeaders: {
              'X-Entity-Ref-ID': 'clean-results-booking-reminder',
              'List-Unsubscribe': '<mailto:connect@rivvak.com?subject=unsubscribe>',
            },
            emailTemplate:
              'Hi {{firstName}},\n\nThis is a quick reminder that your {{sessionType}} at Clean Results House of Fitness is scheduled for {{scheduledAt}}.\n\nLocation: Clean Results — House of Fitness, West Palm Beach, FL\nQuestions: Call or text (561) 324-2189.\n\nSee you on the turf!',
            runCount: 64,
            lastRunAt: nowIso,
          },
          {
            id: 'wf_retention_checkin',
            name: 'Member Retention 7/14/30-Day Check-In',
            trigger: 'retention_checkin',
            delayMinutes: 0,
            channel: 'SMS',
            active: true,
            managedBy: 'Rivvak Media',
            checkpointsDays: [7, 14, 30],
            template:
              'Hey {{firstName}}, checking in from Clean Results! How is training feeling so far? Reply anytime if you want Bobby to adjust your split.',
            smsScript:
              'Hey {{firstName}}, checking in from Clean Results! How is training feeling so far? Reply anytime if you want Bobby to adjust your split.',
            emailSubject: 'How is your training feeling at Clean Results, {{firstName}}?',
            emailHeaders: {
              'X-Entity-Ref-ID': 'clean-results-retention-checkin',
              'List-Unsubscribe': '<mailto:connect@rivvak.com?subject=unsubscribe>',
            },
            emailTemplate:
              'Hey {{firstName}},\n\nChecking in from Clean Results! How is your routine feeling? Whether you want to adjust your lifting split, dial in nutrition, or work around a tight joint, Bobby and the team are here to help.\n\nKeep crushing it,\nClean Results Team',
            runCount: 39,
            lastRunAt: nowIso,
          },
          {
            id: 'wf_birthday_sms',
            name: 'Member Birthday SMS Celebration',
            trigger: 'member_birthday',
            delayMinutes: 0,
            channel: 'SMS',
            active: true,
            managedBy: 'Rivvak Media',
            template:
              'Happy Birthday {{firstName}}! From Bobby and the entire Clean Results crew — come grab a complimentary recovery shake on your next lift.',
            smsScript:
              'Happy Birthday {{firstName}}! From Bobby and the entire Clean Results crew — come grab a complimentary recovery shake on your next lift.',
            emailSubject: 'Happy Birthday from Bobby & Clean Results House of Fitness!',
            emailHeaders: {
              'X-Entity-Ref-ID': 'clean-results-birthday',
              'List-Unsubscribe': '<mailto:connect@rivvak.com?subject=unsubscribe>',
            },
            emailTemplate:
              'Happy Birthday, {{firstName}}!\n\nFrom Bobby and the entire Clean Results family — hope you have an incredible day. Come by the gym this week for a complimentary post-workout recovery shake on us!\n\nCheers,\nBobby & Clean Results Staff',
            runCount: 19,
            lastRunAt: nowIso,
          },
          {
            id: 'wf_missed_call',
            name: 'Missed-Call Text-Back',
            trigger: 'missed_call',
            delayMinutes: 1,
            channel: 'SMS',
            active: true,
            managedBy: 'Rivvak Media',
            template:
              'Sorry we missed your call at Clean Results House of Fitness — Bobby is on the gym floor coaching. Text us here and we will get right back to you!',
            smsScript:
              'Sorry we missed your call at Clean Results House of Fitness — Bobby is on the gym floor coaching. Text us here and we will get right back to you!',
            emailSubject: 'Sorry we missed your call — Clean Results House of Fitness',
            emailHeaders: {
              'X-Entity-Ref-ID': 'clean-results-missed-call',
              'List-Unsubscribe': '<mailto:connect@rivvak.com?subject=unsubscribe>',
            },
            emailTemplate:
              'Hi {{firstName}},\n\nSorry we missed your call! Bobby is currently on the gym floor working 1-on-1 with a client. Please reply to this email or text (561) 324-2189 with what you need and we will get right back to you.\n\nBest,\nClean Results Staff',
            runCount: 22,
            lastRunAt: nowIso,
          },
          {
            id: 'wf_gbp_review',
            name: 'Policy-Compliant Post-Session Google Review Request',
            trigger: 'session_completed',
            delayMinutes: 120,
            channel: 'SMS',
            active: true,
            managedBy: 'Rivvak Media',
            template:
              'Thanks for training with us at Clean Results, {{firstName}}! If you have 30 seconds, sharing an honest Google review helps local West Palm Beach lifters find us.',
            smsScript:
              'Thanks for training with us at Clean Results, {{firstName}}! If you have 30 seconds, sharing an honest Google review helps local West Palm Beach lifters find us.',
            emailSubject: 'Thank you for training with Clean Results! (Quick Google Review)',
            emailHeaders: {
              'X-Entity-Ref-ID': 'clean-results-gbp-review',
              'List-Unsubscribe': '<mailto:connect@rivvak.com?subject=unsubscribe>',
            },
            emailTemplate:
              'Hi {{firstName}},\n\nThank you for working hard with us at Clean Results House of Fitness! If you enjoyed your session, sharing a quick 30-second Google review means the world to our coaching staff and helps other local West Palm Beach lifters find our private gym.\n\nReview link: https://g.page/r/clean-results/review\n\nThank you for being part of our family!\n— Bobby',
            runCount: 31,
            lastRunAt: nowIso,
          },
        ],
        contacts: [
          {
            id: 'ct_cr_1',
            firstName: 'Marcus',
            lastName: 'Vance',
            name: 'Marcus Vance',
            email: 'marcus.vance@example.com',
            phone: '(561) 555-0114',
            tags: ['Meta Lead', 'Body by Bobby', 'West Palm Beach'],
            status: 'Lead',
            source: 'Meta Ads — CleanResults_ "Body by Bobby!"',
            birthday: '1993-05-14',
            injuryNotes: 'Mild right shoulder impingement on overhead press.',
            membershipTier: 'Prospect',
            joinedAt: minusDays(3),
            lastCheckInAt: minusDays(3),
            customFields: {
              injuryIntake: 'Mild right shoulder impingement on overhead press.',
              birthday: '1993-05-14',
              leadSource: 'Meta Ads — CleanResults_ "Body by Bobby!"',
              membershipTier: 'Prospect',
            },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: 'ct_cr_2',
            firstName: 'Elena',
            lastName: 'Rostova',
            name: 'Elena Rostova',
            email: 'elena.r@example.com',
            phone: '(561) 555-0132',
            tags: ['Tour Scheduled', 'Personal Training'],
            status: 'Active Member',
            source: 'Google Search & Maps GBP',
            birthday: '1991-08-22',
            injuryNotes: 'Lower back stiffness; prefers trap-bar deadlifts.',
            membershipTier: '1-on-1 Coaching',
            joinedAt: minusDays(14),
            lastCheckInAt: minusDays(14),
            customFields: {
              injuryIntake: 'Lower back stiffness; prefers trap-bar deadlifts.',
              birthday: '1991-08-22',
              leadSource: 'Google Search & Maps GBP',
              membershipTier: '1-on-1 Coaching',
            },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: 'ct_cr_3',
            firstName: 'Tessa',
            lastName: 'Miller',
            name: 'Tessa Miller',
            email: 'tessa.miller@example.com',
            phone: '(561) 555-0195',
            tags: ['Active Member', 'Hybrid Coaching'],
            status: 'Active Member',
            source: 'Website 4K Floor Tour',
            birthday: '1996-02-09',
            injuryNotes: 'None reported.',
            membershipTier: 'Hybrid 3x/wk',
            joinedAt: minusDays(30),
            lastCheckInAt: minusDays(2),
            customFields: {
              injuryIntake: 'None reported.',
              birthday: '1996-02-09',
              leadSource: 'Website 4K Floor Tour',
              membershipTier: 'Hybrid 3x/wk',
            },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
        inboxThreads: [
          {
            id: 'th_cr_ig_1',
            channel: 'Instagram DM',
            contactName: 'Jordan Perez (@jordanp_wpb)',
            contactHandle: '@jordanp_wpb',
            recipientId: 'ig_jordan_001',
            unread: 1,
            lastMessageAt: nowIso,
            preview: 'Saw the Body by Bobby reel — do you have evening coaching slots?',
            messages: [
              {
                id: 'msg_cr_1',
                direction: 'inbound',
                channel: 'Instagram DM',
                sender: '@jordanp_wpb',
                body: 'Saw the Body by Bobby reel — do you have evening coaching slots this week in West Palm Beach?',
                receivedAt: nowIso,
                deliveryMode: 'seeded',
              },
            ],
          },
          {
            id: 'th_cr_sms_1',
            channel: 'SMS',
            contactName: 'Marcus Vance',
            contactPhone: '+15615550114',
            unread: 0,
            lastMessageAt: nowIso,
            preview: 'Confirmed for tomorrow at 10am!',
            messages: [
              {
                id: 'msg_cr_2',
                direction: 'outbound',
                channel: 'SMS',
                sender: 'Clean Results — House of Fitness',
                body: 'Hey Marcus, Bobby from Clean Results here! Want to lock in a 1-on-1 tour tomorrow?',
                receivedAt: nowIso,
                deliveryMode: 'seeded',
              },
              {
                id: 'msg_cr_3',
                direction: 'inbound',
                channel: 'SMS',
                sender: '+15615550114',
                body: 'Confirmed for tomorrow at 10am!',
                receivedAt: nowIso,
                deliveryMode: 'seeded',
              },
            ],
          },
          {
            id: 'th_cr_email_1',
            channel: 'Email',
            contactName: 'Samantha Cole',
            contactEmail: 'samantha.cole@example.com',
            unread: 0,
            lastMessageAt: nowIso,
            preview: 'Corporate wellness passes for 8 staff members',
            messages: [
              {
                id: 'msg_cr_4',
                direction: 'inbound',
                channel: 'Email',
                sender: 'samantha.cole@example.com',
                subject: 'Corporate wellness passes for 8 staff members',
                body: 'Hi Bobby, our Flagler Drive office is looking into semi-private strength sessions for 8 team members.',
                receivedAt: nowIso,
                deliveryMode: 'seeded',
              },
            ],
          },
          {
            id: 'th_cr_gbp_1',
            channel: 'Google Reviews',
            contactName: 'Derrick Holloway (5★ Google Review)',
            rating: 5,
            unread: 0,
            lastMessageAt: nowIso,
            preview: 'Cleanest private training floor in West Palm Beach.',
            messages: [
              {
                id: 'msg_cr_5',
                direction: 'inbound',
                channel: 'Google Reviews',
                sender: 'Derrick Holloway',
                rating: 5,
                body: 'Cleanest private training floor in West Palm Beach. Bobby dialed in my form from day one.',
                receivedAt: nowIso,
                deliveryMode: 'seeded',
              },
            ],
          },
        ],
        opportunities: [
          {
            id: 'opp_cr_1',
            title: 'Marcus Vance — 12-Week Body by Bobby',
            contactName: 'Marcus Vance',
            email: 'marcus.vance@example.com',
            phone: '+15615550114',
            stage: 'Tour / Trial',
            value: 1450,
            source: 'Meta Ads — CleanResults_ "Body by Bobby!"',
            status: 'Open',
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: 'opp_cr_2',
            title: 'Jordan Perez — Evening Semi-Private',
            contactName: 'Jordan Perez',
            email: '',
            phone: '',
            stage: 'New Lead',
            value: 900,
            source: 'Instagram Organic & Reels',
            status: 'Open',
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: 'opp_cr_3',
            title: 'Samantha Cole — Corporate Group (8)',
            contactName: 'Samantha Cole',
            email: 'samantha.cole@example.com',
            phone: '',
            stage: 'In Discussion',
            value: 3600,
            source: 'Google Search & Maps GBP',
            status: 'Open',
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: 'opp_cr_4',
            title: 'Devon Brooks — 7-Day Pass to Monthly',
            contactName: 'Devon Brooks',
            email: 'devon.b@example.com',
            phone: '+15615550178',
            stage: 'Booked',
            value: 780,
            source: 'Meta Ads — CleanResults_ "Body by Bobby!"',
            status: 'Open',
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: 'opp_cr_5',
            title: 'Tessa Miller — Hybrid Coaching 3x/wk',
            contactName: 'Tessa Miller',
            email: 'tessa.miller@example.com',
            phone: '+15615550195',
            stage: 'Active Member',
            value: 2100,
            source: 'Website 4K Floor Tour',
            status: 'Won',
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: 'opp_cr_6',
            title: 'Andre Silva — Q4 Winback',
            contactName: 'Andre Silva',
            email: 'andre.silva@example.com',
            phone: '(561) 555-0188',
            stage: 'Nurture',
            value: 650,
            source: 'Walk-In / Member Referral',
            status: 'Open',
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
        marketing: {
          mediaAssets: [
            { id: 'ma_1', title: '4K Gym Floor Interactive Render', type: 'Image', url: '/assets/cr-master-gym-wall.webp', tags: ['4K', 'Floor Tour'] },
            { id: 'ma_2', title: 'Body by Bobby Transformation Reel', type: 'Video', url: '/assets/reel-misc.webp', tags: ['IG Reel', 'Meta Ad'] },
            { id: 'ma_3', title: 'Turf & Sled Conditioning Bay', type: 'Image', url: '/assets/cr-facility-turf.webp', tags: ['GBP', 'Turf'] },
          ],
          scheduledPosts: [
            {
              id: 'sp_1',
              platform: 'IG Reel',
              title: 'Body by Bobby — 6AM West Palm Beach Turf Finisher',
              caption: 'Zero crowded commercial racks. Private turf, calibrated plates, and custom splits in West Palm Beach.',
              scheduledAt: plusHours(48),
              status: 'Scheduled',
            },
            {
              id: 'sp_2',
              platform: 'FB Post',
              title: '7-Day VIP Strength Assessment Pass',
              caption: 'West Palm Beach, Wellington & Jupiter athletes — lock in your 1-on-1 body-comp & tour slot.',
              scheduledAt: plusHours(72),
              status: 'Scheduled',
            },
            {
              id: 'sp_3',
              platform: 'GBP Update',
              title: 'New Morning Personal Training Windows Open',
              caption: 'Updated morning coaching availability at Clean Results House of Fitness.',
              scheduledAt: plusHours(96),
              status: 'Scheduled',
            },
          ],
          brandBoard: {
            colors: ['#09090B', '#10B981', '#FFFFFF', '#F8F9FA'],
            fonts: 'Plus Jakarta Sans / DM Sans',
            serviceAreas: 'West Palm Beach, Wellington, Jupiter, Palm Beach Gardens',
          },
          templates: [
            { id: 'tpl_1', title: 'New Lead Speed SMS', channel: 'SMS', body: 'Hey {{firstName}}, Bobby from Clean Results! Got your request — want to swing by for a quick tour today or tomorrow?' },
            { id: 'tpl_2', title: 'Injury Intake Follow-Up', channel: 'SMS', body: 'Quick prep before your assessment, {{firstName}}: any knee, back, or shoulder history we should work around?' },
            { id: 'tpl_3', title: '14-Day Reactivation', channel: 'SMS', body: 'Hey {{firstName}}, saved you a quiet floor slot this week at Clean Results. Want me to put you down for Thursday?' },
            { id: 'tpl_4', title: 'Member Birthday Wish', channel: 'SMS', body: 'Happy Birthday {{firstName}}! Next recovery shake at Clean Results is on Bobby.' },
            { id: 'tpl_5', title: '5-Star Google Review Ask', channel: 'SMS', body: 'Loved having you train with us, {{firstName}}! Mind dropping an honest Google review for Clean Results?' },
            { id: 'tpl_6', title: 'IG Transformation Reel Caption', channel: 'IG Reel', body: 'Consistent form, customized programming, zero guesswork. Clean Results — West Palm Beach.' },
          ],
        },
        executionLogs: [],
        outboundQueue: [],
        processedScheduleKeys: {},
      },
      'carleen-ligozio': {
        slug: 'carleen-ligozio',
        id: 'c_carleen',
        business: 'Carleen Ligozio',
        owner: 'Carleen Ligozio',
        phone: '(561) 841-6097',
        email: 'cligozio@me.com',
        location: 'West Palm Beach, FL & Southampton, NY',
        accessCode: 'CARLEEN-2026',
        assignedDemos: ['/pages/demo-clothes'],
        customUrl: '',
        webhookUrl: '',
        twilioNumber: '',
        igUserId: '',
        modules: {
          analytics: { enabled: true, mode: 'self', label: 'Website & Analytics' },
          ads: { enabled: true, mode: 'managed', label: 'Meta Ad Manager' },
          calendars: { enabled: true, mode: 'self', label: 'Calendars & Bookings' },
          workflows: { enabled: true, mode: 'managed', label: 'Workflows & Email/SMS' },
          contacts: { enabled: true, mode: 'self', label: 'Contacts (CRM)' },
          inbox: { enabled: true, mode: 'self', label: 'Conversations (Inbox)' },
          opportunities: { enabled: true, mode: 'self', label: 'Opportunities (Funnel)' },
          marketing: { enabled: true, mode: 'self', label: 'Marketing Extras' },
        },
        campaigns: [
          {
            id: 'cmp_cl_launch',
            name: 'Carleen Ligozio — Official Boutique Showcase',
            platform: 'Meta Ads (IG Carousel)',
            status: 'Paused',
            managedBy: 'Rivvak Media',
            targetLocations: ['West Palm Beach, FL', 'Palm Beach, FL', 'Southampton, NY'],
            objective: 'Private Styling Appointments & Lookbook',
            dailyBudget: 35,
            spend: 0,
            leads: 0,
            cpl: 0,
          },
        ],
        leadSources: [
          { name: 'Google Business Profile (WPB & Southampton)', count: 14, conversionPct: 42 },
          { name: 'Instagram Boutique DMs', count: 11, conversionPct: 36 },
          { name: 'Private Client Referrals', count: 9, conversionPct: 67 },
        ],
        bookings: [
          {
            id: 'bk_cl_1',
            leadName: 'Victoria Sterling',
            phone: '+15615550241',
            email: 'v.sterling@example.com',
            sessionType: 'Private Resort Styling Appointment (WPB)',
            staff: 'Carleen Ligozio',
            scheduledAt: plusHours(30),
            status: 'Confirmed',
            notes: '3727 S Dixie Hwy showroom visit.',
          },
        ],
        workflows: [
          {
            id: 'wf_cl_gbp_cleanup',
            name: 'GBP Verification & Impersonation Cleanup',
            trigger: 'manual',
            delayMinutes: 0,
            channel: 'Email',
            active: true,
            managedBy: 'Rivvak Media',
            template: 'Status update for Carleen: GBP edit & registrar/host takedown notices active for carleenligoziollc-fl.com.',
            runCount: 1,
            lastRunAt: nowIso,
          },
          {
            id: 'wf_cl_launch',
            name: 'Official Boutique Website & VIP Styling Invite',
            trigger: 'new_lead',
            delayMinutes: 2,
            channel: 'Email',
            active: true,
            managedBy: 'Rivvak Media',
            template: 'Welcome {{firstName}}, thank you for reaching out to Carleen Ligozio. Reply with your preferred showroom (West Palm Beach or Southampton).',
            runCount: 0,
            lastRunAt: null,
          },
        ],
        contacts: [
          {
            id: 'ct_cl_1',
            firstName: 'Victoria',
            lastName: 'Sterling',
            name: 'Victoria Sterling',
            email: 'v.sterling@example.com',
            phone: '(561) 555-0241',
            tags: ['VIP Client', 'West Palm Beach'],
            status: 'Active Member',
            source: 'Private Client Referrals',
            birthday: '1985-09-12',
            injuryNotes: '',
            membershipTier: 'VIP Styling',
            joinedAt: minusDays(10),
            lastCheckInAt: minusDays(10),
            customFields: {
              injuryIntake: '',
              birthday: '1985-09-12',
              leadSource: 'Private Client Referrals',
              membershipTier: 'VIP Styling',
            },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
        inboxThreads: [
          {
            id: 'th_cl_email_1',
            channel: 'Email',
            contactName: 'Victoria Sterling',
            contactEmail: 'v.sterling@example.com',
            unread: 1,
            lastMessageAt: nowIso,
            preview: 'Confirming Friday afternoon at 3727 S Dixie Hwy',
            messages: [
              {
                id: 'msg_cl_1',
                direction: 'inbound',
                channel: 'Email',
                sender: 'v.sterling@example.com',
                subject: 'Friday Showroom Visit',
                body: 'Confirming Friday afternoon at 3727 S Dixie Hwy for the seasonal resort preview.',
                receivedAt: nowIso,
                deliveryMode: 'seeded',
              },
            ],
          },
        ],
        opportunities: [
          {
            id: 'opp_cl_1',
            title: 'Victoria Sterling — Seasonal Capsule',
            contactName: 'Victoria Sterling',
            email: 'v.sterling@example.com',
            phone: '(561) 555-0241',
            stage: 'Booked',
            value: 4200,
            source: 'Private Client Referrals',
            status: 'Open',
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
        marketing: {
          mediaAssets: [
            { id: 'ma_cl_1', title: 'Luxury Apparel Boutique Hero', type: 'Image', url: '/assets/showcase-clothes.webp', tags: ['Lookbook', 'Apparel'] },
          ],
          scheduledPosts: [
            {
              id: 'sp_cl_1',
              platform: 'IG Reel',
              title: 'West Palm Beach & Southampton Resort Preview',
              caption: 'Private showroom appointments open on S Dixie Hwy and Jobs Lane.',
              scheduledAt: plusHours(60),
              status: 'Scheduled',
            },
          ],
          brandBoard: {
            colors: ['#09090B', '#18181B', '#FFFFFF'],
            fonts: 'Editorial Serif / DM Sans',
            serviceAreas: '3727 S Dixie Hwy, West Palm Beach, FL 33405 & 16 Jobs Ln, Southampton, NY',
          },
          templates: [
            { id: 'tpl_cl_1', title: 'Private Appointment Invite', channel: 'Email', body: 'Dear {{firstName}}, we would love to welcome you to our West Palm Beach or Southampton showroom.' },
          ],
        },
        executionLogs: [],
        outboundQueue: [],
        processedScheduleKeys: {},
      },
      'blue-diamond-pools': {
        slug: 'blue-diamond-pools',
        id: 'c_blue_diamond',
        business: 'Blue Diamond Pools',
        owner: 'Jaime',
        phone: '(954) 755-0777',
        email: 'info@bluediamondpools.com',
        location: 'Broward & Palm Beach County, FL',
        accessCode: 'BLUEDIAMOND-2026',
        assignedDemos: ['/demo/pool'],
        customUrl: 'https://rivvak.com/demo/pool',
        webhookUrl: '',
        twilioNumber: env.TWILIO_FROM_NUMBER || '',
        igUserId: env.META_IG_USER_ID || '',
        modules: {
          analytics: { enabled: true, mode: 'self', label: 'Website & Analytics' },
          ads: { enabled: true, mode: 'managed', label: 'Meta Ad Manager' },
          calendars: { enabled: true, mode: 'self', label: 'Calendars & Bookings' },
          workflows: { enabled: true, mode: 'managed', label: 'Workflows & Email/SMS' },
          contacts: { enabled: true, mode: 'self', label: 'Contacts (CRM)' },
          inbox: { enabled: true, mode: 'self', label: 'Conversations (Inbox)' },
          opportunities: { enabled: true, mode: 'self', label: 'Opportunities (Funnel)' },
          marketing: { enabled: true, mode: 'self', label: 'Marketing Extras' },
        },
        campaigns: [
          {
            id: 'cmp_bdp_resurface',
            name: 'Diamond Brite & Pool Remodel (Broward / Palm Beach)',
            platform: 'Google Search & Local Map Pack',
            status: 'Active',
            managedBy: 'Rivvak Media',
            targetLocations: ['Boca Raton, FL', 'Parkland, FL', 'Coral Springs, FL', 'West Palm Beach, FL', 'Fort Lauderdale, FL'],
            objective: 'High-Ticket Resurfacing, Remodels & Weekly Route Quotes',
            dailyBudget: 40,
            spend: 0,
            leads: 1,
            cpl: 0,
          },
        ],
        leadSources: [
          { name: 'Interactive Pool Calculator (/demo/pool)', count: 14, conversionPct: 42 },
          { name: 'Google Search & Maps GBP', count: 19, conversionPct: 36 },
          { name: 'Broward & Palm Beach Referrals', count: 11, conversionPct: 64 },
        ],
        bookings: [
          {
            id: 'bk_bdp_1',
            leadName: 'Patricia Alvarez (Parkland)',
            phone: '+19545550188',
            email: 'palvarez@example.com',
            sessionType: 'Diamond Brite Quartz & Glass Tile Estimate',
            staff: 'Jaime',
            scheduledAt: plusHours(22),
            status: 'Tour Scheduled',
            notes: 'Standard 15k gal pool + raised spa; chalky marcite plaster replacement.',
          },
        ],
        workflows: [
          {
            id: 'wf_bdp_speed_to_lead',
            name: 'Pool Estimate Speed-to-Lead SMS (<60s)',
            trigger: 'new_lead',
            delayMinutes: 1,
            channel: 'SMS',
            active: true,
            managedBy: 'Rivvak Media',
            template:
              'Hi {{firstName}}, Jaime from Blue Diamond Pools (FL #CPC1459702) here! Got your pool quote request — what morning or afternoon works for a quick backyard measurement?',
            runCount: 0,
            lastRunAt: null,
          },
          {
            id: 'wf_bdp_review',
            name: 'FTC-Compliant Post-Service Google Review Ask',
            trigger: 'booking_completed',
            delayMinutes: 120,
            channel: 'SMS',
            active: true,
            managedBy: 'Rivvak Media',
            template:
              'Thanks for trusting Blue Diamond Pools with your pool! If you would like to share honest feedback on Google, tap here anytime.',
            runCount: 0,
            lastRunAt: null,
          },
        ],
        contacts: [
          {
            id: 'ct_bdp_1',
            firstName: 'Jaime',
            lastName: '(Owner — State #CPC1459702)',
            name: 'Jaime (Owner)',
            email: 'info@bluediamondpools.com',
            phone: '(954) 755-0777',
            tags: ['Owner', 'CPC1459702', 'CPO'],
            status: 'Active Member',
            source: 'Google Doc — Jaime Pool Company',
            birthday: '',
            injuryNotes: 'Broward & Palm Beach County since 1997',
            membershipTier: 'Tier 2 Staging',
            joinedAt: minusDays(1),
            lastCheckInAt: minusDays(1),
            customFields: {
              license: 'State #CPC1459702',
              leadSource: '72-Hour Staging Preview',
            },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
        inboxThreads: [
          {
            id: 'th_bdp_1',
            channel: 'Email',
            contactName: 'Rivvak Media Studio',
            contactEmail: 'connect@rivvak.com',
            unread: 1,
            lastMessageAt: nowIso,
            preview: '72-hour interactive staging preview live at rivvak.com/demo/pool',
            messages: [
              {
                id: 'msg_bdp_1',
                direction: 'inbound',
                channel: 'Email',
                sender: 'connect@rivvak.com',
                subject: 'Blue Diamond Pools 72-Hour Staging Preview',
                body: 'Jaime, your interactive pool cleaner canvas, algae-to-crystal slider, and 20-second quote calculator are staged at https://rivvak.com/demo/pool.',
                receivedAt: nowIso,
                deliveryMode: 'seeded',
              },
            ],
          },
        ],
        opportunities: [
          {
            id: 'opp_bdp_1',
            title: 'Patricia Alvarez — Diamond Brite Resurface',
            contactName: 'Patricia Alvarez',
            email: 'palvarez@example.com',
            phone: '+19545550188',
            stage: 'Tour / Trial',
            value: 6850,
            source: 'Interactive Pool Calculator (/demo/pool)',
            status: 'Open',
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
        marketing: {
          mediaAssets: [
            { id: 'ma_bdp_1', title: 'Blue Diamond Pools Live Showcase', type: 'Interactive Demo', url: '/demo/pool', tags: ['Pool', 'South Florida'] },
          ],
          scheduledPosts: [
            {
              id: 'sp_bdp_1',
              platform: 'IG Reel',
              title: 'Green-to-Crystal Acid Wash & Diamond Brite Reveal',
              caption: 'Licensed South Florida pool builders since 1997 (#CPC1459702). Get an instant estimate in 20 seconds.',
              scheduledAt: plusHours(48),
              status: 'Scheduled',
            },
          ],
          brandBoard: {
            colors: ['#0A0F14', '#5AD1FF', '#FFD23F', '#F4F7F9'],
            fonts: 'Archivo / Inter Tight / JetBrains Mono',
            serviceAreas: 'Boca Raton, Parkland, Coral Springs, Fort Lauderdale, West Palm Beach, Wellington, Delray Beach',
          },
          templates: [
            { id: 'tpl_bdp_1', title: 'Pool Quote Follow-Up SMS', channel: 'SMS', body: 'Hi {{firstName}}, Jaime from Blue Diamond Pools (#CPC1459702) here! Happy to stop by for an exact measurement this week.' },
          ],
        },
        executionLogs: [],
        outboundQueue: [],
        processedScheduleKeys: {},
      },
    },
    publicLeads: [
      {
        id: 'lead_blue_diamond_pools',
        ticketId: 'RV-BDP-001',
        name: 'Jaime',
        business: 'Blue Diamond Pools',
        email: 'info@bluediamondpools.com',
        phone: '(954) 755-0777',
        website: 'https://bluediamondpools.com/',
        pageUrl: 'https://bluediamondpools.com/',
        location: 'Broward & Palm Beach County',
        industry: 'Pools & Outdoor',
        scope: 'Interactive Pool Transformation Showcase + Quote Calculator + Broward & Palm Beach Local SEO',
        estimatedSetup: '$1,950',
        estimatedMonthly: '$500/mo',
        message: 'Seeded prospect: Blue Diamond Pools (Jaime) — https://bluediamondpools.com/ — Broward & Palm Beach County.',
        status: 'qualified',
        source: 'Google Doc — Jaime Pool Company',
        notes: 'Initial agency prospect synced from Google Doc — Jaime Pool Company.',
        emailDispatched: false,
        emailMode: 'seeded',
        autoReplySent: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    stripeEvents: [],
    analytics: {
      days: {},
      recentEvents: [],
      updatedAt: null,
    },
  };
  for (const [slug, client] of Object.entries(defaultStore.clients)) {
    if (client && typeof client === 'object') {
      if (!client.slug) client.slug = slug;
      client.onboarding = createDefaultOnboarding({}, client);
    }
  }
  return defaultStore;
}

const OFFICIAL_SUPPORT_EMAIL = 'connect@rivvak.com';
const OFFICIAL_SUPPORT_PHONE = '(561) 645-0618';
const VALID_AGREEMENT_STATUSES = new Set(['draft', 'sent', 'signed']);
const VALID_INVOICE_STATUSES = new Set(['not_created', 'open', 'invoice_sent', 'paid']);
const VALID_CALL_STATUSES = new Set(['unscheduled', 'scheduled', 'completed']);
const VALID_CALL_PLATFORMS = new Set(['Google Meet', 'Zoom', 'Phone Call']);
const VALID_MILESTONE_STAGES = new Set(['Done', 'In Progress', 'Waiting', 'N/A']);
const VALID_MILESTONE_FIELDS = new Set(['discovery', 'build', 'review', 'live']);
const VALID_DELIVERABLE_CATEGORIES = new Set(['staging', 'document', 'asset', 'live']);
const DEFAULT_PAYMENT_METHODS = [
  'Shopify Pay',
  'Apple Pay',
  'Google Pay',
  'Credit Card',
  'ACH Bank Transfer',
];

function normalizeMilestoneStage(val, fallback = 'Waiting') {
  const s = String(val || '').trim();
  if (VALID_MILESTONE_STAGES.has(s)) return s;
  const low = s.toLowerCase();
  if (low === 'done' || low === 'complete' || low === 'completed') return 'Done';
  if (low === 'in progress' || low === 'in_progress' || low === 'active') return 'In Progress';
  if (low === 'n/a' || low === 'na') return 'N/A';
  if (low === 'waiting' || low === 'pending') return 'Waiting';
  return VALID_MILESTONE_STAGES.has(fallback) ? fallback : 'Waiting';
}

function buildDefaultPaymentTerms(setupUsd, monthlyUsd) {
  const s = round2(Math.max(0, Number(setupUsd || 0)));
  const m = round2(Math.max(0, Number(monthlyUsd || 0)));
  if (s > 0 && m > 0) {
    return `$${s.toLocaleString('en-US')} project setup plus $${m.toLocaleString('en-US')}/mo Growth OS retainer via Shopify Checkout. Month to month after initial build with zero lock in.`;
  }
  if (s > 0) {
    return `$${s.toLocaleString('en-US')} one time project setup via Shopify Checkout. Zero lock in.`;
  }
  if (m > 0) {
    return `$${m.toLocaleString('en-US')}/mo Growth OS retainer via Shopify Checkout. Month to month with zero lock in.`;
  }
  return 'Project investment and monthly Growth OS retainer billed securely via Shopify Checkout with zero lock in.';
}

function buildDefaultMilestones(nowIso = new Date().toISOString()) {
  return [
    {
      id: 'ms_p1_agreement',
      phase: 'Phase 1: Discovery & Onboarding',
      title: 'Send & Sign Client Agreement',
      discovery: 'In Progress',
      build: 'N/A',
      review: 'N/A',
      live: 'N/A',
      updatedAt: nowIso,
    },
    {
      id: 'ms_p1_invoice',
      phase: 'Phase 1: Discovery & Onboarding',
      title: 'Complete Shopify Invoice & Kickoff Deposit',
      discovery: 'Waiting',
      build: 'N/A',
      review: 'N/A',
      live: 'N/A',
      updatedAt: nowIso,
    },
    {
      id: 'ms_p1_call',
      phase: 'Phase 1: Discovery & Onboarding',
      title: 'Schedule Kickoff Strategy Call',
      discovery: 'Waiting',
      build: 'N/A',
      review: 'N/A',
      live: 'N/A',
      updatedAt: nowIso,
    },
    {
      id: 'ms_p1_assets',
      phase: 'Phase 1: Discovery & Onboarding',
      title: 'Collect Brand Assets & Domain Access',
      discovery: 'Waiting',
      build: 'N/A',
      review: 'N/A',
      live: 'N/A',
      updatedAt: nowIso,
    },
    {
      id: 'ms_p2_preview',
      phase: 'Phase 2: 72 Hour Preview & Core Build',
      title: '72 Hour Interactive Staging Preview',
      discovery: 'Done',
      build: 'In Progress',
      review: 'Waiting',
      live: 'Waiting',
      updatedAt: nowIso,
    },
    {
      id: 'ms_p2_growth_os',
      phase: 'Phase 2: 72 Hour Preview & Core Build',
      title: 'Growth OS CRM, Inbox & Lead Automation Setup',
      discovery: 'Waiting',
      build: 'Waiting',
      review: 'Waiting',
      live: 'Waiting',
      updatedAt: nowIso,
    },
    {
      id: 'ms_p3_seo',
      phase: 'Phase 3: QA, SEO & Launch',
      title: 'Mobile QA, Local SEO Schema & Analytics Verification',
      discovery: 'N/A',
      build: 'Waiting',
      review: 'Waiting',
      live: 'Waiting',
      updatedAt: nowIso,
    },
    {
      id: 'ms_p3_launch',
      phase: 'Phase 3: QA, SEO & Launch',
      title: 'Production Domain Cutover & Go Live',
      discovery: 'N/A',
      build: 'Waiting',
      review: 'Waiting',
      live: 'Waiting',
      updatedAt: nowIso,
    },
  ];
}

/**
 * Create a clean default onboarding structure for a client.
 * @param {object} [input]
 * @param {object} [client]
 * @returns {object}
 */
function createDefaultOnboarding(input = {}, client = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const cl = client && typeof client === 'object' && !Array.isArray(client) ? client : {};
  const nowIso = new Date().toISOString();

  const slug =
    String(src.slug || cl.slug || 'client')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-|-$/g, '') || 'client';
  const business = String(src.business || cl.business || slug).trim() || slug;
  const email = String(src.email || cl.email || '').trim();

  const agIn = src.agreement && typeof src.agreement === 'object' ? src.agreement : {};
  const invIn = src.shopifyInvoice && typeof src.shopifyInvoice === 'object' ? src.shopifyInvoice : {};
  const welIn = src.welcome && typeof src.welcome === 'object' ? src.welcome : {};
  const callIn = src.strategyCall && typeof src.strategyCall === 'object' ? src.strategyCall : {};

  const setupUsd = round2(Math.max(0, parseMoney(src.setupUsd ?? invIn.setupUsd ?? agIn.setupUsd ?? 0)));
  const monthlyUsd = round2(
    Math.max(0, parseMoney(src.monthlyUsd ?? invIn.monthlyUsd ?? agIn.monthlyUsd ?? cl.retainer ?? 0))
  );
  const explicitTotal = src.totalUsd !== undefined ? src.totalUsd : invIn.totalUsd;
  const totalUsd =
    explicitTotal !== undefined && explicitTotal !== null && explicitTotal !== ''
      ? round2(Math.max(0, parseMoney(explicitTotal)))
      : round2(setupUsd + monthlyUsd);

  const agreementDeliverablesSource = Array.isArray(agIn.deliverables)
    ? agIn.deliverables
    : Array.isArray(src.agreementDeliverables)
      ? src.agreementDeliverables
      : Array.isArray(src.deliverables) && src.deliverables.every((d) => typeof d === 'string')
        ? src.deliverables
        : null;

  const agreementDeliverables =
    agreementDeliverablesSource && agreementDeliverablesSource.length > 0
      ? agreementDeliverablesSource.map((d) => String(d || '').trim()).filter(Boolean)
      : [
          '72 hour interactive staging preview on dedicated demo URL',
          'Custom high converting website and Growth OS client portal',
          'Lead capture forms, speed to lead automation, and unified inbox setup',
          'Local SEO schema, Google Business Profile optimization, and analytics tracking',
          'Mobile responsive QA and production domain launch',
        ];

  const portalDeliverablesSource =
    Array.isArray(src.deliverables) && src.deliverables.some((d) => d && typeof d === 'object')
      ? src.deliverables
      : null;

  const defaultDeliverables = portalDeliverablesSource
    ? portalDeliverablesSource.map((d, idx) => ({
        id: String(d.id || `del_${idx + 1}`),
        label: String(d.label || d.title || d.url || 'Deliverable').trim(),
        url: String(d.url || '').trim(),
        category: VALID_DELIVERABLE_CATEGORIES.has(d.category) ? d.category : 'asset',
        addedBy: d.addedBy === 'client' ? 'client' : 'agency',
        addedAt: d.addedAt || nowIso,
      }))
    : cl.customUrl
      ? [
          {
            id: 'del_staging_1',
            label: `${business} Interactive Staging Preview`,
            url: String(cl.customUrl).trim(),
            category: 'staging',
            addedBy: 'agency',
            addedAt: nowIso,
          },
        ]
      : [];

  const cleanPrefix = slug.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'RIVVAK';

  return {
    agreement: {
      agreementId: String(agIn.agreementId || src.agreementId || `AGR-${cleanPrefix}-2026`),
      version: String(agIn.version || '2026.1'),
      scopeSummary:
        String(
          agIn.scopeSummary ??
            src.scopeSummary ??
            `Custom website build, 72 hour interactive staging preview, local SEO, and Growth OS automation setup for ${business}.`
        ).trim(),
      deliverables: agreementDeliverables,
      timelineText: String(
        agIn.timelineText || src.timelineText || '72 hour interactive staging preview, 7 to 14 day production launch'
      ).trim(),
      paymentTerms: String(
        agIn.paymentTerms || src.paymentTerms || buildDefaultPaymentTerms(setupUsd, monthlyUsd)
      ).trim(),
      ownershipClause: String(
        agIn.ownershipClause || '100% client ownership of code, domain, and brand assets with zero lock in.'
      ).trim(),
      status: VALID_AGREEMENT_STATUSES.has(agIn.status) ? agIn.status : 'draft',
      signerName: String(agIn.signerName || ''),
      signerTitle: String(agIn.signerTitle || ''),
      signerEmail: String(agIn.signerEmail || email || ''),
      signedAt: agIn.signedAt || null,
      signerIp: String(agIn.signerIp || ''),
      userAgent: String(agIn.userAgent || ''),
      agreementHash: String(agIn.agreementHash || ''),
    },
    shopifyInvoice: {
      draftOrderId: invIn.draftOrderId ? String(invIn.draftOrderId) : null,
      orderId: invIn.orderId ? String(invIn.orderId) : null,
      invoiceNumber: String(invIn.invoiceNumber || ''),
      invoiceUrl: String(invIn.invoiceUrl || ''),
      totalUsd,
      setupUsd,
      monthlyUsd,
      currency: String(invIn.currency || 'USD').toUpperCase(),
      status: VALID_INVOICE_STATUSES.has(invIn.status) ? invIn.status : 'not_created',
      paymentMethods:
        Array.isArray(invIn.paymentMethods) && invIn.paymentMethods.length > 0
          ? invIn.paymentMethods.map((m) => String(m).trim()).filter(Boolean)
          : DEFAULT_PAYMENT_METHODS.slice(),
      sentAt: invIn.sentAt || null,
      paidAt: invIn.paidAt || null,
      lastSyncedAt: invIn.lastSyncedAt || null,
      mode: String(invIn.mode || ''),
    },
    welcome: {
      headline: String(welIn.headline || `Welcome to Rivvak Media, ${business}`).trim(),
      introNote: String(
        welIn.introNote ||
          'Your dedicated Project HQ is active. Review and sign your agreement, complete checkout when ready, upload brand assets, and lock in your kickoff strategy call all in one place.'
      ).trim(),
      whatHappensNext:
        Array.isArray(welIn.whatHappensNext) && welIn.whatHappensNext.length > 0
          ? welIn.whatHappensNext.map((s) => String(s || '').trim()).filter(Boolean)
          : [
              'Review and electronically sign your Client Agreement inside Project HQ.',
              'Complete your Shopify invoice checkout via Shopify Pay, Apple Pay, Google Pay, card, or ACH.',
              'Upload your logo, brand guidelines, photography, or domain access links in the Assets Hub.',
              'Attend your 30 minute Kickoff Strategy Call with the Rivvak Media team.',
              'Review your 72 hour interactive staging preview before full 7 to 14 day production launch.',
            ],
      assetChecklist:
        Array.isArray(welIn.assetChecklist) && welIn.assetChecklist.length > 0
          ? welIn.assetChecklist.map((s) => String(s || '').trim()).filter(Boolean)
          : [
              'Primary logo files (SVG, PNG, or vector source)',
              'Domain registrar access or preferred domain name',
              'High resolution photos, team headshots, or project gallery',
              'Service pricing, promotions, and core offer details',
              'Google Business Profile and social account links',
            ],
      supportEmail: OFFICIAL_SUPPORT_EMAIL,
      supportPhone: OFFICIAL_SUPPORT_PHONE,
      sentAt: welIn.sentAt || null,
      lastEmailMode: String(welIn.lastEmailMode || ''),
    },
    strategyCall: {
      status: VALID_CALL_STATUSES.has(callIn.status) ? callIn.status : 'unscheduled',
      scheduledIso: callIn.scheduledIso || null,
      timezone: String(callIn.timezone || 'America/New_York'),
      durationMin: Number(callIn.durationMin || 30) || 30,
      platform: VALID_CALL_PLATFORMS.has(callIn.platform) ? callIn.platform : 'Google Meet',
      meetingUrl: String(callIn.meetingUrl || ''),
      notes: String(callIn.notes || ''),
      bookedAt: callIn.bookedAt || null,
      caldavSynced: Boolean(callIn.caldavSynced),
    },
    milestones:
      Array.isArray(src.milestones) && src.milestones.length > 0
        ? src.milestones.map((m, idx) => ({
            id: String(m?.id || `ms_${idx + 1}`),
            phase: String(m?.phase || 'Phase 1: Discovery & Onboarding'),
            title: String(m?.title || 'Deliverable'),
            discovery: normalizeMilestoneStage(m?.discovery, 'Waiting'),
            build: normalizeMilestoneStage(m?.build, 'Waiting'),
            review: normalizeMilestoneStage(m?.review, 'Waiting'),
            live: normalizeMilestoneStage(m?.live, 'Waiting'),
            updatedAt: m?.updatedAt || nowIso,
          }))
        : buildDefaultMilestones(nowIso),
    deliverables: defaultDeliverables,
    clientNotes: Array.isArray(src.clientNotes)
      ? src.clientNotes.map((n, idx) => ({
          id: String(n?.id || `note_${idx + 1}`),
          author: String(n?.author || 'Client'),
          text: String(n?.text || '').trim(),
          createdAt: n?.createdAt || nowIso,
        }))
      : [],
    launchedAt: src.launchedAt || null,
    portalUrl: String(src.portalUrl || `https://rivvak.com/pages/client-portal?client=${encodeURIComponent(slug)}`),
  };
}

/**
 * Normalize an existing or partial onboarding record against current defaults.
 * @param {object} [raw]
 * @param {object} [client]
 * @returns {object}
 */
function normalizeOnboarding(raw = {}, client = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const defaults = createDefaultOnboarding(input, client);
  const nowIso = new Date().toISOString();

  const rawAg = input.agreement && typeof input.agreement === 'object' ? input.agreement : {};
  const rawInv = input.shopifyInvoice && typeof input.shopifyInvoice === 'object' ? input.shopifyInvoice : {};
  const rawWel = input.welcome && typeof input.welcome === 'object' ? input.welcome : {};
  const rawCall = input.strategyCall && typeof input.strategyCall === 'object' ? input.strategyCall : {};

  const milestones =
    Array.isArray(input.milestones) && input.milestones.length > 0
      ? input.milestones.map((m, idx) => ({
          id: String(m?.id || `ms_${idx + 1}`),
          phase: String(m?.phase || 'Phase 1: Discovery & Onboarding'),
          title: String(m?.title || 'Deliverable'),
          discovery: normalizeMilestoneStage(m?.discovery, 'Waiting'),
          build: normalizeMilestoneStage(m?.build, 'Waiting'),
          review: normalizeMilestoneStage(m?.review, 'Waiting'),
          live: normalizeMilestoneStage(m?.live, 'Waiting'),
          updatedAt: m?.updatedAt || nowIso,
        }))
      : defaults.milestones;

  const deliverables = Array.isArray(input.deliverables)
    ? input.deliverables
        .filter((d) => d && typeof d === 'object')
        .map((d, idx) => ({
          id: String(d.id || `del_${idx + 1}`),
          label: String(d.label || d.title || d.url || 'Deliverable').trim(),
          url: String(d.url || '').trim(),
          category: VALID_DELIVERABLE_CATEGORIES.has(d.category) ? d.category : 'asset',
          addedBy: d.addedBy === 'client' ? 'client' : 'agency',
          addedAt: d.addedAt || nowIso,
        }))
    : defaults.deliverables;

  const clientNotes = Array.isArray(input.clientNotes)
    ? input.clientNotes
        .filter((n) => n && typeof n === 'object' && String(n.text || '').trim())
        .map((n, idx) => ({
          id: String(n.id || `note_${idx + 1}`),
          author: String(n.author || 'Client').trim(),
          text: String(n.text || '').trim(),
          createdAt: n.createdAt || nowIso,
        }))
    : defaults.clientNotes;

  return {
    agreement: {
      ...defaults.agreement,
      ...rawAg,
      version: String(rawAg.version || defaults.agreement.version || '2026.1'),
      deliverables:
        Array.isArray(rawAg.deliverables) && rawAg.deliverables.length > 0
          ? rawAg.deliverables.map((d) => String(d || '').trim()).filter(Boolean)
          : defaults.agreement.deliverables,
      status: VALID_AGREEMENT_STATUSES.has(rawAg.status) ? rawAg.status : defaults.agreement.status,
    },
    shopifyInvoice: {
      ...defaults.shopifyInvoice,
      ...rawInv,
      draftOrderId: rawInv.draftOrderId ? String(rawInv.draftOrderId) : null,
      orderId: rawInv.orderId ? String(rawInv.orderId) : null,
      setupUsd: round2(Math.max(0, parseMoney(rawInv.setupUsd ?? defaults.shopifyInvoice.setupUsd))),
      monthlyUsd: round2(Math.max(0, parseMoney(rawInv.monthlyUsd ?? defaults.shopifyInvoice.monthlyUsd))),
      totalUsd: round2(Math.max(0, parseMoney(rawInv.totalUsd ?? defaults.shopifyInvoice.totalUsd))),
      currency: String(rawInv.currency || defaults.shopifyInvoice.currency || 'USD').toUpperCase(),
      status: VALID_INVOICE_STATUSES.has(rawInv.status) ? rawInv.status : defaults.shopifyInvoice.status,
      paymentMethods:
        Array.isArray(rawInv.paymentMethods) && rawInv.paymentMethods.length > 0
          ? rawInv.paymentMethods.map((m) => String(m).trim()).filter(Boolean)
          : DEFAULT_PAYMENT_METHODS.slice(),
    },
    welcome: {
      ...defaults.welcome,
      ...rawWel,
      whatHappensNext:
        Array.isArray(rawWel.whatHappensNext) && rawWel.whatHappensNext.length > 0
          ? rawWel.whatHappensNext.map((s) => String(s || '').trim()).filter(Boolean)
          : defaults.welcome.whatHappensNext,
      assetChecklist:
        Array.isArray(rawWel.assetChecklist) && rawWel.assetChecklist.length > 0
          ? rawWel.assetChecklist.map((s) => String(s || '').trim()).filter(Boolean)
          : defaults.welcome.assetChecklist,
      supportEmail: OFFICIAL_SUPPORT_EMAIL,
      supportPhone: OFFICIAL_SUPPORT_PHONE,
    },
    strategyCall: {
      ...defaults.strategyCall,
      ...rawCall,
      status: VALID_CALL_STATUSES.has(rawCall.status) ? rawCall.status : defaults.strategyCall.status,
      durationMin: Number(rawCall.durationMin || defaults.strategyCall.durationMin || 30) || 30,
      platform: VALID_CALL_PLATFORMS.has(rawCall.platform) ? rawCall.platform : defaults.strategyCall.platform,
      caldavSynced: Boolean(rawCall.caldavSynced),
    },
    milestones,
    deliverables,
    clientNotes,
    launchedAt: input.launchedAt !== undefined ? input.launchedAt : defaults.launchedAt,
    portalUrl: String(input.portalUrl || defaults.portalUrl),
  };
}

/**
 * Merge partial onboarding updates safely while preserving defaults and enum invariants.
 * @param {object} existingRaw
 * @param {object} patchData
 * @param {object} client
 * @returns {object}
 */
function mergeOnboardingUpdates(existingRaw = {}, patchData = {}, client = {}) {
  const base = normalizeOnboarding(existingRaw, client);
  const p = patchData && typeof patchData === 'object' && !Array.isArray(patchData) ? patchData : {};
  const nowIso = new Date().toISOString();

  const nextAgreement = {
    ...base.agreement,
    ...(p.agreement && typeof p.agreement === 'object' ? p.agreement : {}),
  };
  if (p.scopeSummary !== undefined) {
    nextAgreement.scopeSummary = String(p.scopeSummary || '').trim();
  }
  if (Array.isArray(p.agreementDeliverables)) {
    nextAgreement.deliverables = p.agreementDeliverables.map((d) => String(d || '').trim()).filter(Boolean);
  } else if (Array.isArray(p.deliverables) && p.deliverables.length > 0 && p.deliverables.every((d) => typeof d === 'string')) {
    nextAgreement.deliverables = p.deliverables.map((d) => String(d || '').trim()).filter(Boolean);
  }

  const nextInvoice = {
    ...base.shopifyInvoice,
    ...(p.shopifyInvoice && typeof p.shopifyInvoice === 'object' ? p.shopifyInvoice : {}),
  };
  if (p.setupUsd !== undefined) {
    nextInvoice.setupUsd = round2(Math.max(0, parseMoney(p.setupUsd)));
  }
  if (p.monthlyUsd !== undefined) {
    nextInvoice.monthlyUsd = round2(Math.max(0, parseMoney(p.monthlyUsd)));
  }
  if (p.totalUsd !== undefined) {
    nextInvoice.totalUsd = round2(Math.max(0, parseMoney(p.totalUsd)));
  } else if (p.setupUsd !== undefined || p.monthlyUsd !== undefined) {
    nextInvoice.totalUsd = round2(nextInvoice.setupUsd + nextInvoice.monthlyUsd);
  }
  if (
    p.paymentTerms === undefined &&
    !(p.agreement && p.agreement.paymentTerms !== undefined) &&
    (p.setupUsd !== undefined || p.monthlyUsd !== undefined) &&
    nextAgreement.status !== 'signed'
  ) {
    nextAgreement.paymentTerms = buildDefaultPaymentTerms(nextInvoice.setupUsd, nextInvoice.monthlyUsd);
  }

  const nextWelcome = {
    ...base.welcome,
    ...(p.welcome && typeof p.welcome === 'object' ? p.welcome : {}),
    supportEmail: OFFICIAL_SUPPORT_EMAIL,
    supportPhone: OFFICIAL_SUPPORT_PHONE,
  };

  const nextCall = {
    ...base.strategyCall,
    ...(p.strategyCall && typeof p.strategyCall === 'object' ? p.strategyCall : {}),
  };

  let nextMilestones = Array.isArray(p.milestones) ? p.milestones.slice() : base.milestones.slice();
  if (p.milestoneUpdate && typeof p.milestoneUpdate === 'object') {
    const upd = p.milestoneUpdate;
    const idx = nextMilestones.findIndex(
      (m) => (upd.id && m.id === upd.id) || (upd.title && normText(m.title) === normText(upd.title))
    );
    if (idx !== -1) {
      const cur = { ...nextMilestones[idx] };
      if (upd.field && VALID_MILESTONE_FIELDS.has(upd.field)) {
        cur[upd.field] = normalizeMilestoneStage(upd.value, cur[upd.field]);
      }
      if (upd.patch && typeof upd.patch === 'object') {
        for (const f of VALID_MILESTONE_FIELDS) {
          if (upd.patch[f] !== undefined) cur[f] = normalizeMilestoneStage(upd.patch[f], cur[f]);
        }
        if (upd.patch.title !== undefined) cur.title = String(upd.patch.title || cur.title).trim();
        if (upd.patch.phase !== undefined) cur.phase = String(upd.patch.phase || cur.phase).trim();
      }
      cur.updatedAt = nowIso;
      nextMilestones[idx] = cur;
    }
  }
  if (p.addMilestone && typeof p.addMilestone === 'object' && String(p.addMilestone.title || '').trim()) {
    nextMilestones.push({
      id: String(p.addMilestone.id || `ms_${crypto.randomUUID().slice(0, 8)}`),
      phase: String(p.addMilestone.phase || 'Phase 2: 72 Hour Preview & Core Build').trim(),
      title: String(p.addMilestone.title).trim(),
      discovery: normalizeMilestoneStage(p.addMilestone.discovery, 'Waiting'),
      build: normalizeMilestoneStage(p.addMilestone.build, 'Waiting'),
      review: normalizeMilestoneStage(p.addMilestone.review, 'Waiting'),
      live: normalizeMilestoneStage(p.addMilestone.live, 'Waiting'),
      updatedAt: nowIso,
    });
  }

  let nextDeliverables =
    Array.isArray(p.deliverables) && p.deliverables.some((d) => d && typeof d === 'object')
      ? p.deliverables.slice()
      : base.deliverables.slice();
  if (p.addDeliverable && typeof p.addDeliverable === 'object' && (p.addDeliverable.url || p.addDeliverable.label)) {
    nextDeliverables.push({
      id: String(p.addDeliverable.id || `del_${crypto.randomUUID().slice(0, 8)}`),
      label: String(p.addDeliverable.label || p.addDeliverable.url || 'Deliverable').trim(),
      url: String(p.addDeliverable.url || '').trim(),
      category: VALID_DELIVERABLE_CATEGORIES.has(p.addDeliverable.category) ? p.addDeliverable.category : 'asset',
      addedBy: p.addDeliverable.addedBy === 'client' ? 'client' : 'agency',
      addedAt: p.addDeliverable.addedAt || nowIso,
    });
  }

  let nextNotes = Array.isArray(p.clientNotes) ? p.clientNotes.slice() : base.clientNotes.slice();
  if (p.addNote) {
    const noteObj = typeof p.addNote === 'string' ? { text: p.addNote } : p.addNote;
    if (noteObj && String(noteObj.text || '').trim()) {
      nextNotes.push({
        id: String(noteObj.id || `note_${crypto.randomUUID().slice(0, 8)}`),
        author: String(noteObj.author || 'Rivvak Media').trim(),
        text: String(noteObj.text).trim(),
        createdAt: noteObj.createdAt || nowIso,
      });
    }
  }

  return normalizeOnboarding(
    {
      agreement: nextAgreement,
      shopifyInvoice: nextInvoice,
      welcome: nextWelcome,
      strategyCall: nextCall,
      milestones: nextMilestones,
      deliverables: nextDeliverables,
      clientNotes: nextNotes,
      launchedAt: p.launchedAt !== undefined ? p.launchedAt : base.launchedAt,
      portalUrl: p.portalUrl !== undefined ? p.portalUrl : base.portalUrl,
    },
    client
  );
}

/**
 * Mark a named onboarding milestone row as Done (e.g., Agreement or Strategy Call).
 * @param {object} onboarding
 * @param {{ id?: string, titlePattern?: RegExp }} matcher
 * @param {string} [timestamp]
 */
function markOnboardingMilestoneDone(onboarding, matcher = {}, timestamp = new Date().toISOString()) {
  if (!onboarding || !Array.isArray(onboarding.milestones)) return;
  const row = onboarding.milestones.find(
    (m) =>
      (matcher.id && m.id === matcher.id) ||
      (matcher.titlePattern && matcher.titlePattern.test(String(m.title || '')))
  );
  if (!row) return;
  row.discovery = 'Done';
  for (const f of ['build', 'review', 'live']) {
    if (row[f] && row[f] !== 'N/A') {
      row[f] = 'Done';
    }
  }
  row.updatedAt = timestamp;
}

/**
 * Resolve the JSON store file path from options or environment.
 * @param {object} options
 * @returns {string}
 */
function resolveStorePath(options = {}) {
  if (options.storePath) return path.resolve(options.storePath);
  const dataDir = options.dataDir || process.env.DATA_DIR || path.join(__dirname, 'data');
  return path.join(path.resolve(dataDir), 'store.json');
}

/**
 * Normalize required store fields cleanly without clobbering existing tenant data.
 * @param {object} parsed
 * @param {object} env
 * @returns {object}
 */
function normalizeStoreShape(parsed, env = process.env) {
  const defaults = createDefaultStore(env);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return defaults;
  }
  if (!parsed.clients || typeof parsed.clients !== 'object' || Array.isArray(parsed.clients)) {
    parsed.clients = defaults.clients;
  } else {
    for (const [slug, defClient] of Object.entries(defaults.clients)) {
      if (!parsed.clients[slug]) {
        parsed.clients[slug] = defClient;
      }
    }
    for (const [slug, client] of Object.entries(parsed.clients)) {
      if (client && typeof client === 'object' && !Array.isArray(client)) {
        if (!client.slug) client.slug = slug;
        client.onboarding = normalizeOnboarding(client.onboarding, client);
      }
    }
  }
  if (!parsed.settings || typeof parsed.settings !== 'object') {
    parsed.settings = defaults.settings;
  } else {
    parsed.settings = { ...defaults.settings, ...parsed.settings };
  }
  if (!parsed.adminState || typeof parsed.adminState !== 'object') {
    parsed.adminState = defaults.adminState;
  }
  if (!Array.isArray(parsed.publicLeads)) {
    parsed.publicLeads = defaults.publicLeads;
  }
  if (!Array.isArray(parsed.stripeEvents)) {
    parsed.stripeEvents = [];
  }
  if (!parsed.analytics || typeof parsed.analytics !== 'object' || Array.isArray(parsed.analytics)) {
    parsed.analytics = { days: {}, recentEvents: [], updatedAt: null };
  }
  if (!parsed.analytics.days || typeof parsed.analytics.days !== 'object' || Array.isArray(parsed.analytics.days)) {
    parsed.analytics.days = {};
  }
  if (!Array.isArray(parsed.analytics.recentEvents)) {
    parsed.analytics.recentEvents = [];
  }
  if (!parsed.version) {
    parsed.version = 2;
  }
  opsEngine.ensureOpsStore(parsed);
  return parsed;
}

/**
 * Attempt to parse a store JSON file on disk, ensuring it contains a valid clients map.
 * @param {string} filePath
 * @returns {object|null}
 */
function tryReadValidStoreFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.clients || typeof parsed.clients !== 'object' || Array.isArray(parsed.clients)) {
      return null;
    }
    return parsed;
  } catch (_) {
    return null;
  }
}

/**
 * Load store from disk with automatic .bak recovery on missing/corrupted store.json.
 * @param {string} storePath
 * @param {object} env
 * @returns {object}
 */
function loadStoreFromFile(storePath, env = process.env) {
  const actualPath = storePath ? path.resolve(storePath) : resolveStorePath();
  fs.mkdirSync(path.dirname(actualPath), { recursive: true });
  const bakPath = `${actualPath}.bak`;

  const primary = tryReadValidStoreFile(actualPath);
  if (primary) {
    return normalizeStoreShape(primary, env);
  }

  const backup = tryReadValidStoreFile(bakPath);
  if (backup) {
    const recovered = normalizeStoreShape(backup, env);
    const serialized = JSON.stringify(recovered, null, 2);
    const tmpPath = `${actualPath}.${process.pid}.${Date.now()}.recover.tmp`;
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, actualPath);
    return recovered;
  }

  const initial = createDefaultStore(env);
  saveStoreToFile(actualPath, initial);
  return initial;
}

/**
 * Atomically persist store JSON to disk (.tmp + rename) and maintain a valid .bak snapshot.
 * @param {string} storePath
 * @param {object} store
 */
function saveStoreToFile(storePath, store) {
  const actualPath = storePath ? path.resolve(storePath) : resolveStorePath();
  fs.mkdirSync(path.dirname(actualPath), { recursive: true });
  store.updatedAt = new Date().toISOString();
  const serialized = JSON.stringify(store, null, 2);
  const bakPath = `${actualPath}.bak`;

  if (fs.existsSync(actualPath)) {
    try {
      const currentRaw = fs.readFileSync(actualPath, 'utf8');
      if (currentRaw.trim()) {
        const parsed = JSON.parse(currentRaw);
        if (parsed && typeof parsed.clients === 'object') {
          const bakTmp = `${bakPath}.${process.pid}.${Date.now()}.tmp`;
          fs.writeFileSync(bakTmp, currentRaw, 'utf8');
          fs.renameSync(bakTmp, bakPath);
        }
      }
    } catch (_) {
      // Never overwrite a good .bak with corrupted store.json bytes
    }
  }

  const tmpPath = `${actualPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, serialized, 'utf8');
  fs.renameSync(tmpPath, actualPath);
}

/**
 * Execute a SQL statement against Neon serverless HTTP SQL endpoint.
 * Zero external npm runtime dependencies: uses native node https.request.
 * @param {string} dbUrl
 * @param {string} queryText
 * @param {Array<any>} [params]
 * @returns {Promise<object>}
 */
function executeNeonSql(dbUrl, queryText, params = []) {
  return new Promise((resolve, reject) => {
    let hostname;
    try {
      const u = new url.URL(dbUrl);
      hostname = u.hostname;
    } catch (err) {
      return reject(new Error(`Invalid DATABASE_URL: ${err.message}`));
    }

    const payload = JSON.stringify({ query: queryText, params });
    const req = https.request(
      {
        hostname,
        port: 443,
        path: '/sql',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Neon-Connection-String': dbUrl,
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(JSON.parse(body));
            } catch (err) {
              resolve({ raw: body });
            }
          } else {
            reject(new Error(`Neon SQL error (HTTP ${res.statusCode}): ${body}`));
          }
        });
      }
    );

    req.on('error', (err) => {
      reject(new Error(`Neon SQL network error: ${err.message}`));
    });

    req.setTimeout(15000, () => {
      req.destroy(new Error('Neon SQL request timed out after 15000ms'));
    });

    req.write(payload);
    req.end();
  });
}

let _dbInitPromise = null;

/**
 * Auto-initialize the 'rivvak_store' table in PostgreSQL.
 * (id TEXT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL)
 * @param {string} dbUrl
 * @returns {Promise<void>}
 */
async function ensurePostgresTableInitialized(dbUrl) {
  if (_dbInitPromise) return _dbInitPromise;
  _dbInitPromise = (async () => {
    const ddl = `CREATE TABLE IF NOT EXISTS rivvak_store (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL
    );`;
    await executeNeonSql(dbUrl, ddl);
  })().catch((err) => {
    _dbInitPromise = null;
    throw err;
  });
  return _dbInitPromise;
}

/**
 * Load store from Neon PostgreSQL 'rivvak_store' table.
 * If row is missing, seeds from disk store.json (or default store) and persists to PostgreSQL.
 * @param {string} dbUrl
 * @param {string} storePath
 * @param {object} env
 * @returns {Promise<object>}
 */
async function loadStoreFromPostgres(dbUrl, storePath, env = process.env) {
  try {
    await ensurePostgresTableInitialized(dbUrl);
    const selectSql = `SELECT data, updated_at FROM rivvak_store WHERE id = $1 LIMIT 1;`;
    const result = await executeNeonSql(dbUrl, selectSql, ['main']);
    if (result && Array.isArray(result.rows) && result.rows.length > 0) {
      let rowData = result.rows[0].data;
      if (typeof rowData === 'string') {
        try {
          rowData = JSON.parse(rowData);
        } catch (_) {}
      }
      const normalized = normalizeStoreShape(rowData, env);
      if (result.rows[0].updated_at) {
        normalized.updatedAt = new Date(result.rows[0].updated_at).toISOString();
      }
      if (storePath) {
        try {
          saveStoreToFile(storePath, normalized);
        } catch (_) {}
      }
      return normalized;
    }

    // Row not yet in PostgreSQL: migrate existing local store.json or seed defaults
    let seedStore = null;
    if (storePath) {
      const local = tryReadValidStoreFile(storePath);
      if (local) {
        seedStore = normalizeStoreShape(local, env);
      }
    }
    if (!seedStore) {
      seedStore = createDefaultStore(env);
    }
    await saveStoreToPostgres(dbUrl, storePath, seedStore);
    return seedStore;
  } catch (err) {
    console.error(`[rivvak-store] PostgreSQL read failed (${err.message}), falling back to disk store`);
    return loadStoreFromFile(storePath, env);
  }
}

/**
 * Persist store to Neon PostgreSQL 'rivvak_store' table and synchronize local disk file.
 * @param {string} dbUrl
 * @param {string} storePath
 * @param {object} store
 * @returns {Promise<void>}
 */
async function saveStoreToPostgres(dbUrl, storePath, store) {
  // Always update disk file first so local backup is immediate
  if (storePath) {
    try {
      saveStoreToFile(storePath, store);
    } catch (_) {}
  }
  await ensurePostgresTableInitialized(dbUrl);
  store.updatedAt = new Date().toISOString();
  const serialized = JSON.stringify(store);
  const upsertSql = `INSERT INTO rivvak_store (id, data, updated_at)
    VALUES ($1, $2, $3)
    ON CONFLICT (id) DO UPDATE SET
      data = EXCLUDED.data,
      updated_at = EXCLUDED.updated_at;`;
  await executeNeonSql(dbUrl, upsertSql, ['main', serialized, store.updatedAt]);
}

/**
 * Retrieve database URL from env or process.env.
 * @param {object} env
 * @returns {string|null}
 */
function getDatabaseUrl(env = process.env) {
  if (env && env !== process.env) {
    if (typeof env.DATABASE_URL === 'string' && env.DATABASE_URL.trim()) {
      return env.DATABASE_URL.trim();
    }
    return null;
  }
  if (process.env.DATABASE_URL && typeof process.env.DATABASE_URL === 'string' && process.env.DATABASE_URL.trim()) {
    return process.env.DATABASE_URL.trim();
  }
  return null;
}

/**
 * Check if PostgreSQL storage is configured and active.
 * @param {object} env
 * @returns {boolean}
 */
function isDatabaseConfigured(env = process.env) {
  const urlStr = getDatabaseUrl(env);
  return Boolean(urlStr && /^postgres(ql)?:\/\//i.test(urlStr));
}

/**
 * Load store. Activates persistent PostgreSQL storage when DATABASE_URL is set,
 * while preserving atomic JSON store.json fallback when DATABASE_URL is unset.
 * @param {string} storePath
 * @param {object} [env]
 * @returns {object|Promise<object>}
 */
function loadStore(storePath, env = process.env) {
  const actualPath = storePath ? path.resolve(storePath) : resolveStorePath();
  const dbUrl = getDatabaseUrl(env);
  if (dbUrl) {
    return loadStoreFromPostgres(dbUrl, actualPath, env);
  }
  return loadStoreFromFile(actualPath, env);
}

/**
 * Save store. Activates persistent PostgreSQL storage when DATABASE_URL is set,
 * while preserving atomic JSON store.json fallback when DATABASE_URL is unset.
 * @param {string} storePath
 * @param {object} store
 * @param {object} [env]
 * @returns {void|Promise<void>}
 */
function saveStore(storePath, store, env = process.env) {
  const actualPath = storePath ? path.resolve(storePath) : resolveStorePath();
  const dbUrl = getDatabaseUrl(env);
  if (dbUrl) {
    return saveStoreToPostgres(dbUrl, actualPath, store);
  }
  return saveStoreToFile(actualPath, store);
}

/**
 * Constant-time token comparison via SHA-256 digests and crypto.timingSafeEqual.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function safeEqualToken(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Alias preserved for internal callers.
 */
function safeEqual(a, b) {
  return safeEqualToken(a, b);
}

/**
 * Apply baseline defensive HTTP security headers.
 * @param {http.ServerResponse} res
 */
function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
}

/**
 * Escape HTML special characters for safe server-side rendering.
 * @param {string} value
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Check whether Native TLS SMTP credentials are configured.
 * @param {object} env
 * @returns {boolean}
 */
function isSmtpConfigured(env = process.env) {
  return Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);
}

/**
 * Check whether any live transactional email provider (Resend or SMTP) is configured.
 * @param {object} env
 * @returns {boolean}
 */
function isLiveEmailConfigured(env = process.env) {
  return Boolean(env.RESEND_API_KEY || isSmtpConfigured(env));
}

const INTEGRATION_CATALOG = [
  {
    id: 'rivvak-first-party-analytics',
    name: 'Rivvak First-Party Analytics',
    category: 'Core Platform',
    keys: ['DATABASE_URL'],
    alwaysActive: true,
    setupUrl: 'https://rivvak.com/dashboard?tab=integrations',
    unlocks: 'Server-persisted storefront traffic, engaged sessions, conversions, top pages & attribution without 3rd-party cookies',
  },
  {
    id: 'neon-postgresql',
    name: 'Neon PostgreSQL',
    category: 'Core Platform',
    keys: ['DATABASE_URL'],
    setupUrl: 'https://console.neon.tech/',
    unlocks: 'Persistent cloud store (rivvak_store) across deploys & restarts',
  },
  {
    id: 'privateemail-smtp',
    name: 'PrivateEmail SMTP',
    category: 'Core Platform',
    keys: ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'],
    setupUrl: 'https://ap.www.namecheap.com/',
    unlocks: 'Instant lead alerts, 72-hour auto-reply receipts & client emails',
  },
  {
    id: 'privateemail-imap',
    name: 'PrivateEmail IMAP',
    category: 'Core Platform',
    keys: ['IMAP_HOST', 'IMAP_USER', 'IMAP_PASS'],
    fallbacks: {
      IMAP_HOST: 'SMTP_HOST',
      IMAP_USER: 'SMTP_USER',
      IMAP_PASS: 'SMTP_PASS',
    },
    setupUrl: 'https://ap.www.namecheap.com/',
    unlocks: 'Read-only connect@rivvak.com inbox summary inside Partner Dashboard',
  },
  {
    id: 'shopify-storefront-cors',
    name: 'Shopify Storefront CORS',
    category: 'Core Platform',
    keys: ['ALLOWED_ORIGINS'],
    setupUrl: 'https://admin.shopify.com/store/fdguvq-yv/themes',
    unlocks: 'Authorized cross-origin browser requests from Shopify & rivvak.com',
  },
  {
    id: 'google-analytics-4',
    name: 'Google Analytics 4',
    category: 'Analytics & Ads',
    keys: ['GA4_PROPERTY_ID', 'GA4_SERVICE_ACCOUNT_JSON'],
    fallbacks: {
      GA4_SERVICE_ACCOUNT_JSON: 'GOOGLE_SERVICE_ACCOUNT_JSON',
    },
    setupUrl: 'https://analytics.google.com/analytics/web/',
    unlocks: 'Overview Column 1: Engaged Sessions, Engagement Rate, Sessions & Total Users',
  },
  {
    id: 'google-ads',
    name: 'Google Ads',
    category: 'Analytics & Ads',
    keys: [
      'GOOGLE_ADS_DEVELOPER_TOKEN',
      'GOOGLE_ADS_CLIENT_ID',
      'GOOGLE_ADS_CLIENT_SECRET',
      'GOOGLE_ADS_REFRESH_TOKEN',
      'GOOGLE_ADS_CUSTOMER_ID',
    ],
    setupUrl: 'https://ads.google.com/aw/overview',
    unlocks: 'Overview Column 2: Ad Clicks, Spend/MRR, Conversions & Top Campaigns',
  },
  {
    id: 'meta-facebook-instagram',
    name: 'Meta / Facebook & Instagram',
    category: 'Analytics & Ads',
    keys: ['META_ACCESS_TOKEN', 'META_AD_ACCOUNT_ID', 'META_IG_USER_ID', 'META_VERIFY_TOKEN'],
    setupUrl: 'https://business.facebook.com/events_manager2',
    unlocks: 'Overview Column 3: Followers, Engagement, Impressions, IG DMs & Meta Ads',
  },
  {
    id: 'tiktok-business',
    name: 'TikTok Business',
    category: 'Analytics & Ads',
    keys: ['TIKTOK_ACCESS_TOKEN', 'TIKTOK_ADVERTISER_ID'],
    setupUrl: 'https://ads.tiktok.com/i18n/events_manager/',
    unlocks: 'Short-form Reels & TikTok ad attribution metrics',
  },
  {
    id: 'google-search-console-gbp',
    name: 'Google Search Console & GBP',
    category: 'Analytics & Ads',
    keys: ['GSC_SITE_URL', 'GOOGLE_SERVICE_ACCOUNT_JSON'],
    fallbacks: {
      GOOGLE_SERVICE_ACCOUNT_JSON: 'GA4_SERVICE_ACCOUNT_JSON',
    },
    setupUrl: 'https://search.google.com/search-console?resource_id=https%3A%2F%2Frivvak.com%2F',
    unlocks: 'Organic search impressions, Map-Pack visibility & Google Business reviews',
  },
  {
    id: 'shopify-checkout-billing',
    name: 'Shopify Checkout (Agency Billing)',
    category: 'Billing, SMS & Automation',
    keys: ['ALLOWED_ORIGINS'],
    alwaysActive: true,
    setupUrl: 'https://admin.shopify.com/store/fdguvq-yv/settings/payments',
    unlocks: 'Rivvak agency retainer checkout via Shopify (clients enter their own Stripe keys inside /pages/client-portal)',
  },
  {
    id: 'shopify-admin-finances',
    name: 'Shopify Admin & Finances API',
    category: 'Billing, SMS & Automation',
    keys: ['SHOPIFY_SHOP_DOMAIN', 'SHOPIFY_CLIENT_ID', 'SHOPIFY_CLIENT_SECRET'],
    fallbacks: {
      SHOPIFY_CLIENT_ID: 'SHOPIFY_ADMIN_ACCESS_TOKEN',
      SHOPIFY_CLIENT_SECRET: 'SHOPIFY_ADMIN_ACCESS_TOKEN',
    },
    setupUrl: 'https://dev.shopify.com/dashboard/156058651/apps/340290797569/settings',
    unlocks: 'Live Shopify Orders, Draft Orders, Refunds, Net Collected Revenue & Partner P&L Profit Sync',
  },
  {
    id: 'twilio-sms',
    name: 'Twilio SMS',
    category: 'Billing, SMS & Automation',
    keys: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'],
    setupUrl: 'https://console.twilio.com/',
    unlocks: 'Live 2-way SMS inbox, missed-call text-back & booking reminders',
  },
  {
    id: 'resend-email',
    name: 'Resend Email',
    category: 'Billing, SMS & Automation',
    keys: ['RESEND_API_KEY', 'RESEND_FROM'],
    setupUrl: 'https://resend.com/api-keys',
    unlocks: 'High-deliverability HTTP transactional email dispatch',
  },
  {
    id: 'webhook-bridge',
    name: 'Make / n8n Webhook Bridge',
    category: 'Billing, SMS & Automation',
    keys: ['WEBHOOK_URL'],
    setupUrl: 'https://www.make.com/en/scenarios',
    unlocks: 'Outbound workflow forwarding to Make.com, n8n, or Zapier',
  },
];

/**
 * Inspect configured integration status using env booleans ONLY (never exposing raw secret values).
 * @param {object} env
 * @returns {{ ok: boolean, summary: { connected: number, missing: number, total: number }, integrations: Array<object>, timestamp: string }}
 */
function buildIntegrationsStatus(env = process.env) {
  const hasEnv = (key) => {
    if (!env || !(key in env)) return false;
    const val = env[key];
    return typeof val === 'string' ? val.trim().length > 0 : Boolean(val);
  };

  let connectedCount = 0;
  const integrations = INTEGRATION_CATALOG.map((item) => {
    const envFlags = {};
    const envVars = [];
    const presentKeys = [];
    const missingKeys = [];
    let usedFallback = false;
    const fallbackSources = new Set();

    for (const key of item.keys) {
      const direct = hasEnv(key);
      const fallbackKey = item.fallbacks && item.fallbacks[key];
      const viaFallback = !direct && Boolean(fallbackKey && hasEnv(fallbackKey));
      const configured = direct || viaFallback;
      if (viaFallback) {
        usedFallback = true;
        fallbackSources.add(fallbackKey);
      }
      envFlags[key] = configured;
      const entry = { key, configured };
      if (viaFallback) entry.fallbackFrom = fallbackKey;
      envVars.push(entry);
      if (configured) {
        presentKeys.push(key);
      } else {
        missingKeys.push(key);
      }
    }

    const connected = Boolean(item.alwaysActive) || missingKeys.length === 0;
    if (connected) connectedCount++;

    const out = {
      id: item.id,
      name: item.name,
      category: item.category,
      connected,
      status: connected ? 'connected' : 'missing',
      partial: !connected && presentKeys.length > 0,
      requiredKeys: item.keys.slice(),
      presentKeys,
      missingKeys,
      env: envFlags,
      envVars,
      setupUrl: item.setupUrl || '',
      unlocks: item.unlocks,
    };
    if (item.id === 'rivvak-first-party-analytics') {
      out.note = hasEnv('DATABASE_URL')
        ? 'Live first-party storefront beacon persisted in Neon PostgreSQL'
        : 'Live first-party storefront beacon active via JSON store fallback';
    } else if (item.id === 'shopify-checkout-billing') {
      out.note = 'Active via Shopify Checkout (Stripe is self-served per client inside /pages/client-portal)';
    } else if (usedFallback) {
      out.note =
        fallbackSources.has('GOOGLE_SERVICE_ACCOUNT_JSON') || fallbackSources.has('GA4_SERVICE_ACCOUNT_JSON')
          ? 'Active using shared Google Service Account JSON'
          : 'Active using SMTP_HOST / SMTP_USER / SMTP_PASS fallback credentials';
    }
    return out;
  });

  const total = integrations.length;
  return {
    ok: true,
    summary: {
      connected: connectedCount,
      missing: total - connectedCount,
      total,
    },
    integrations,
    timestamp: new Date().toISOString(),
  };
}

const SHOPIFY_FINANCES_CACHE_TTL_MS = 60 * 1000;

function round2(n) {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

function resolveShopifyConfig(env = process.env) {
  const raw = String(env.SHOPIFY_SHOP_DOMAIN || env.SHOPIFY_STORE || 'fdguvq-yv.myshopify.com')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '');
  const shopDomain = raw ? (raw.includes('.') ? raw : `${raw}.myshopify.com`) : 'fdguvq-yv.myshopify.com';
  const shopHandle = shopDomain.replace(/\.myshopify\.com$/i, '') || 'fdguvq-yv';
  const rawMinOrder = env.SHOPIFY_FINANCES_MIN_ORDER_NUMBER;
  const minOrderNumber =
    rawMinOrder !== undefined ? Math.max(0, Number(String(rawMinOrder).trim()) || 0) : 1038;
  const rawMinDate = env.SHOPIFY_FINANCES_MIN_CREATED_AT;
  const minCreatedAt =
    rawMinDate !== undefined
      ? String(rawMinDate).trim().toLowerCase() === 'none'
        ? ''
        : String(rawMinDate).trim()
      : '2026-11-22T22:48:33-05:00';
  return {
    shopDomain,
    shopHandle,
    clientId: String(env.SHOPIFY_CLIENT_ID || '').trim(),
    clientSecret: String(env.SHOPIFY_CLIENT_SECRET || '').trim(),
    staticToken: String(env.SHOPIFY_ADMIN_ACCESS_TOKEN || '').trim(),
    apiVersion: String(env.SHOPIFY_API_VERSION || '2026-01').trim() || '2026-01',
    minOrderNumber,
    minCreatedAt,
  };
}

function extractShopifyOrderNumber(o) {
  const direct = Number(o?.order_number);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const m = String(o?.name || '').match(/(\d+)/);
  if (m) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

function formatShopifyDateParts(isoStr, timeZone = 'America/New_York') {
  const parsed = Date.parse(String(isoStr || ''));
  const dt = Number.isFinite(parsed) ? new Date(parsed) : new Date();
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = {};
  for (const p of fmt.formatToParts(dt)) {
    if (p.type === 'year' || p.type === 'month' || p.type === 'day') {
      parts[p.type] = p.value;
    }
  }
  const month = `${parts.year}-${parts.month}`;
  return { month, date: `${month}-${parts.day}` };
}

function parseShopifyNextLink(linkHeader) {
  if (!linkHeader || typeof linkHeader !== 'string') return '';
  for (const seg of linkHeader.split(',')) {
    const m = seg.match(/<([^>]+)>;\s*rel="?next"?/i);
    if (m && m[1]) return m[1];
  }
  return '';
}

function createZeroShopifySummary() {
  return {
    allTimeGross: 0,
    allTimeRefunded: 0,
    allTimeNet: 0,
    totalUnpaidShopify: 0,
    pendingOrdersTotal: 0,
    openDraftsTotal: 0,
    openDraftsCount: 0,
    orderCount: 0,
    paidOrderCount: 0,
    refundedOrVoidedCount: 0,
    testOrdersCount: 0,
    excludedLegacyOrdersCount: 0,
    draftOrderCount: 0,
  };
}

/**
 * Pure aggregator converting Shopify Orders + Draft Orders into monthly & all-time P&L figures
 * without double-counting completed draft orders against their generated orders.
 */
function aggregateShopifyFinances(orders = [], draftOrders = [], opts = {}) {
  const shopHandle = opts.shopHandle || 'fdguvq-yv';
  const timeZone = opts.timeZone || 'America/New_York';
  const minOrderNum = Math.max(0, Number(opts.minOrderNumber || 0) || 0);
  const minCreatedAt = opts.minCreatedAt ? String(opts.minCreatedAt).trim() : '';
  const minCreatedMs = minCreatedAt ? Date.parse(minCreatedAt) : NaN;
  const byMonth = {};
  const ensureMonth = (m) => {
    if (!byMonth[m]) {
      byMonth[m] = {
        month: m,
        gross: 0,
        refunded: 0,
        netRevenue: 0,
        pendingOrdersTotal: 0,
        openDraftsTotal: 0,
        openDraftsCount: 0,
        orderCount: 0,
        paidOrderCount: 0,
        orders: [],
      };
    }
    return byMonth[m];
  };

  const includedOrderIds = new Set();
  const excludedOrderIds = new Set();
  const normalizedOrders = [];
  const summary = createZeroShopifySummary();

  for (const o of Array.isArray(orders) ? orders : []) {
    if (!o || typeof o !== 'object') continue;
    const idStr = o.id != null ? String(o.id) : '';

    if (o.test === true) {
      if (idStr) excludedOrderIds.add(idStr);
      summary.testOrdersCount++;
      continue;
    }

    const createdIso = o.created_at || o.processed_at || o.updated_at || new Date().toISOString();
    const orderNum = extractShopifyOrderNumber(o);
    const createdMs = Date.parse(createdIso);
    const beforeMinOrder = minOrderNum > 0 && orderNum > 0 && orderNum < minOrderNum;
    const beforeMinDate = Number.isFinite(minCreatedMs) && Number.isFinite(createdMs) && createdMs < minCreatedMs;
    if (beforeMinOrder || beforeMinDate) {
      if (idStr) excludedOrderIds.add(idStr);
      summary.excludedLegacyOrdersCount++;
      continue;
    }

    if (idStr) includedOrderIds.add(idStr);
    summary.orderCount++;
    const { month, date } = formatShopifyDateParts(createdIso, timeZone);
    const fs = String(o.financial_status || '').toLowerCase().trim();
    const cancelled = Boolean(o.cancelled_at) || fs === 'voided';
    const gross = round2(Number(o.total_price || 0));
    const outstanding = round2(Math.max(0, Number(o.total_outstanding || 0)));

    let refundTxSum = 0;
    let hasRefundTx = false;
    for (const rf of Array.isArray(o.refunds) ? o.refunds : []) {
      for (const tx of Array.isArray(rf?.transactions) ? rf.transactions : []) {
        if (String(tx?.kind || '').toLowerCase() === 'refund' && (!tx.status || tx.status === 'success')) {
          refundTxSum = round2(refundTxSum + Number(tx.amount || 0));
          hasRefundTx = true;
        }
      }
    }
    const refunded = hasRefundTx
      ? refundTxSum
      : o.current_total_price != null
        ? round2(Math.max(0, gross - Number(o.current_total_price)))
        : fs === 'refunded'
          ? gross
          : 0;

    let netCollected = 0;
    let pendingAmt = 0;
    let effectiveGross = 0;
    if (cancelled || fs === 'refunded') {
      netCollected = 0;
      summary.refundedOrVoidedCount++;
      summary.allTimeRefunded = round2(summary.allTimeRefunded + refunded);
    } else if (fs === 'paid' || fs === 'partially_refunded') {
      const netFromCurrent = o.current_total_price != null ? Number(o.current_total_price) : gross - refunded;
      netCollected = round2(Math.max(0, netFromCurrent));
      effectiveGross = gross;
      summary.allTimeGross = round2(summary.allTimeGross + gross);
      summary.allTimeRefunded = round2(summary.allTimeRefunded + refunded);
      summary.allTimeNet = round2(summary.allTimeNet + netCollected);
      summary.paidOrderCount++;
    } else if (fs === 'partially_paid') {
      netCollected = round2(Math.max(0, gross - refunded - outstanding));
      pendingAmt = outstanding;
      effectiveGross = netCollected;
      summary.allTimeGross = round2(summary.allTimeGross + netCollected);
      summary.allTimeRefunded = round2(summary.allTimeRefunded + refunded);
      summary.allTimeNet = round2(summary.allTimeNet + netCollected);
      summary.pendingOrdersTotal = round2(summary.pendingOrdersTotal + pendingAmt);
      if (netCollected > 0) summary.paidOrderCount++;
    } else {
      netCollected = 0;
      pendingAmt = outstanding > 0 ? outstanding : o.current_total_price != null ? round2(Number(o.current_total_price)) : gross;
      summary.pendingOrdersTotal = round2(summary.pendingOrdersTotal + pendingAmt);
    }

    const customerName =
      [o.customer?.first_name, o.customer?.last_name].filter(Boolean).join(' ').trim() ||
      o.customer?.email ||
      o.email ||
      o.billing_address?.name ||
      'Walk-In / Direct';
    const lineSummary =
      (Array.isArray(o.line_items) ? o.line_items : [])
        .map((li) => `${Number(li?.quantity || 1) > 1 ? `${li.quantity}x ` : ''}${li?.title || li?.name || 'Item'}`)
        .filter(Boolean)
        .join(', ') || 'Shopify Order';

    const orderItem = {
      id: idStr,
      name: o.name || `#${o.order_number || idStr}`,
      createdAt: createdIso,
      date,
      month,
      customerName,
      lineSummary,
      financialStatus: cancelled ? 'voided' : fs || 'unknown',
      sourceName: o.source_name || 'web',
      gross,
      refunded,
      outstanding: pendingAmt,
      netCollected,
      currency: o.currency || 'USD',
      adminUrl: `https://admin.shopify.com/store/${shopHandle}/orders/${idStr}`,
      kind: 'order',
    };

    const bucket = ensureMonth(month);
    bucket.orderCount++;
    if (netCollected > 0) bucket.paidOrderCount++;
    bucket.gross = round2(bucket.gross + effectiveGross);
    bucket.refunded = round2(bucket.refunded + refunded);
    bucket.netRevenue = round2(bucket.netRevenue + netCollected);
    bucket.pendingOrdersTotal = round2(bucket.pendingOrdersTotal + pendingAmt);
    bucket.orders.push(orderItem);
    normalizedOrders.push(orderItem);
  }

  const normalizedDrafts = [];
  for (const d of Array.isArray(draftOrders) ? draftOrders : []) {
    if (!d || typeof d !== 'object') continue;
    const dId = d.id != null ? String(d.id) : '';
    const linkedOrderId = d.order_id != null ? String(d.order_id) : null;
    const status = String(d.status || '').toLowerCase().trim();
    const createdIso = d.created_at || d.updated_at || new Date().toISOString();
    const draftCreatedMs = Date.parse(createdIso);
    if (status === 'completed') {
      if (linkedOrderId && excludedOrderIds.has(linkedOrderId)) continue;
      if (!linkedOrderId && Number.isFinite(minCreatedMs) && Number.isFinite(draftCreatedMs) && draftCreatedMs < minCreatedMs) {
        continue;
      }
    }
    const { month, date } = formatShopifyDateParts(createdIso, timeZone);
    const totalPrice = round2(Number(d.total_price || 0));
    const customerName =
      [d.customer?.first_name, d.customer?.last_name].filter(Boolean).join(' ').trim() ||
      d.customer?.email ||
      d.email ||
      d.billing_address?.name ||
      'No customer';
    const lineSummary =
      (Array.isArray(d.line_items) ? d.line_items : [])
        .map((li) => `${Number(li?.quantity || 1) > 1 ? `${li.quantity}x ` : ''}${li?.title || li?.name || 'Item'}`)
        .filter(Boolean)
        .join(', ') || 'Draft Order';
    const dedupedWithOrder = status === 'completed' && Boolean(linkedOrderId && includedOrderIds.has(linkedOrderId));
    const adminUrl = `https://admin.shopify.com/store/${shopHandle}/draft_orders/${dId}`;

    if (status === 'open' || status === 'invoice_sent') {
      summary.openDraftsCount++;
      summary.openDraftsTotal = round2(summary.openDraftsTotal + totalPrice);
      const bucket = ensureMonth(month);
      bucket.openDraftsCount++;
      bucket.openDraftsTotal = round2(bucket.openDraftsTotal + totalPrice);
    } else if (status === 'completed' && !dedupedWithOrder && totalPrice > 0) {
      summary.allTimeGross = round2(summary.allTimeGross + totalPrice);
      summary.allTimeNet = round2(summary.allTimeNet + totalPrice);
      summary.paidOrderCount++;
      const fallbackOrder = {
        id: dId,
        name: d.name || `#D${dId}`,
        createdAt: createdIso,
        date,
        month,
        customerName,
        lineSummary,
        financialStatus: 'paid',
        sourceName: 'completed_draft_only',
        gross: totalPrice,
        refunded: 0,
        outstanding: 0,
        netCollected: totalPrice,
        currency: d.currency || 'USD',
        adminUrl,
        kind: 'completed_draft_only',
      };
      const bucket = ensureMonth(month);
      bucket.orderCount++;
      bucket.paidOrderCount++;
      bucket.gross = round2(bucket.gross + totalPrice);
      bucket.netRevenue = round2(bucket.netRevenue + totalPrice);
      bucket.orders.push(fallbackOrder);
      normalizedOrders.push(fallbackOrder);
    }

    normalizedDrafts.push({
      id: dId,
      name: d.name || `#D${dId}`,
      orderId: linkedOrderId,
      dedupedWithOrder,
      status,
      createdAt: createdIso,
      date,
      month,
      customerName,
      lineSummary,
      totalPrice,
      currency: d.currency || 'USD',
      adminUrl,
    });
  }

  summary.draftOrderCount = normalizedDrafts.length;
  summary.totalUnpaidShopify = round2(summary.pendingOrdersTotal + summary.openDraftsTotal);

  const byDateDesc = (a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
  normalizedOrders.sort(byDateDesc);
  normalizedDrafts.sort(byDateDesc);
  for (const m of Object.keys(byMonth)) {
    byMonth[m].orders.sort(byDateDesc);
  }

  return {
    cutoff: {
      minOrderNumber: minOrderNum,
      minCreatedAt: minCreatedAt || null,
      excludedLegacyOrdersCount: summary.excludedLegacyOrdersCount,
    },
    summary,
    byMonth,
    orders: normalizedOrders,
    draftOrders: normalizedDrafts,
  };
}

async function getShopifyAdminAccessToken({ env = process.env, fetchImpl = globalThis.fetch, cache = new Map(), forceRefresh = false }) {
  const cfg = resolveShopifyConfig(env);
  if (cfg.staticToken) {
    return { ok: true, token: cfg.staticToken, source: 'static_token', ...cfg };
  }
  const missingKeys = [];
  if (!cfg.clientId) missingKeys.push('SHOPIFY_CLIENT_ID');
  if (!cfg.clientSecret) missingKeys.push('SHOPIFY_CLIENT_SECRET');
  if (missingKeys.length > 0) {
    return { ok: false, missingKeys, partial: Boolean(cfg.clientId), ...cfg };
  }

  const cacheKey = `shopify:oauth:${cfg.shopDomain}:${cfg.clientId}`;
  if (!forceRefresh) {
    const hit = cache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now() + 30 * 60 * 1000) {
      return { ok: true, token: hit.token, source: 'oauth_cached', ...cfg };
    }
  }

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
  }).toString();

  const res = await fetchImpl(`https://${cfg.shopDomain}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.access_token) {
    const msg = data?.error_description || data?.error || `Shopify OAuth token exchange failed (HTTP ${res.status})`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }

  const expiresSec = Math.max(120, Number(data.expires_in || 86340));
  cache.set(cacheKey, {
    token: data.access_token,
    expiresAt: Date.now() + expiresSec * 1000,
  });
  return { ok: true, token: data.access_token, source: 'oauth_fresh', ...cfg };
}

async function fetchAllShopifyResource(shopDomain, token, apiVersion, initialPath, rootKey, fetchImpl = globalThis.fetch) {
  const items = [];
  let nextUrl = `https://${shopDomain}/admin/api/${apiVersion}${initialPath}`;
  for (let page = 0; page < 10 && nextUrl; page++) {
    const res = await fetchImpl(nextUrl, {
      method: 'GET',
      headers: { 'X-Shopify-Access-Token': token, Accept: 'application/json' },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data?.errors ? JSON.stringify(data.errors) : `Shopify API HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    if (Array.isArray(data?.[rootKey])) {
      items.push(...data[rootKey]);
    }
    const linkHeader = typeof res.headers?.get === 'function' ? res.headers.get('link') : res.headers?.link;
    nextUrl = parseShopifyNextLink(linkHeader);
  }
  return items;
}

async function fetchLiveShopifyFinances({ env = process.env, refresh = false, fetchImpl = globalThis.fetch, cache = new Map() }) {
  const auth = await getShopifyAdminAccessToken({ env, fetchImpl, cache, forceRefresh: false });
  if (!auth.ok) {
    return {
      ok: true,
      connected: false,
      partial: auth.partial,
      missingKeys: auth.missingKeys,
      shopDomain: auth.shopDomain,
      shopHandle: auth.shopHandle,
      setupUrl: 'https://dev.shopify.com/dashboard/156058651/apps/340290797569/settings',
      summary: createZeroShopifySummary(),
      byMonth: {},
      orders: [],
      draftOrders: [],
      timestamp: new Date().toISOString(),
    };
  }

  const finCacheKey = `shopify:finances:${auth.shopDomain}:${auth.minOrderNumber}:${auth.minCreatedAt}`;
  if (!refresh) {
    const cached = cache.get(finCacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return { ...cached.value, cached: true };
    }
  }

  const runFetch = async (tok) => {
    const [orders, draftOrders] = await Promise.all([
      fetchAllShopifyResource(auth.shopDomain, tok, auth.apiVersion, '/orders.json?status=any&limit=250', 'orders', fetchImpl),
      fetchAllShopifyResource(auth.shopDomain, tok, auth.apiVersion, '/draft_orders.json?limit=250', 'draft_orders', fetchImpl),
    ]);
    return { orders, draftOrders };
  };

  let rawData;
  try {
    rawData = await runFetch(auth.token);
  } catch (err) {
    if (err?.status === 401 && auth.source !== 'static_token') {
      const refreshed = await getShopifyAdminAccessToken({ env, fetchImpl, cache, forceRefresh: true });
      rawData = await runFetch(refreshed.token);
    } else {
      throw err;
    }
  }

  const agg = aggregateShopifyFinances(rawData.orders, rawData.draftOrders, {
    shopHandle: auth.shopHandle,
    timeZone: 'America/New_York',
    minOrderNumber: auth.minOrderNumber,
    minCreatedAt: auth.minCreatedAt,
  });
  const nowIso = new Date().toISOString();
  const payload = {
    ok: true,
    connected: true,
    cached: false,
    shopDomain: auth.shopDomain,
    shopHandle: auth.shopHandle,
    syncedAt: nowIso,
    timestamp: nowIso,
    ...agg,
  };
  cache.set(finCacheKey, { value: payload, expiresAt: Date.now() + SHOPIFY_FINANCES_CACHE_TTL_MS });
  return payload;
}

const shopifyDefaultTokenCache = new Map();

/**
 * Call a Shopify Admin REST endpoint with OAuth token caching and single 401 refresh retry.
 * @param {object} env
 * @param {{ method?: string, apiPath: string, body?: any, fetchImpl?: Function, cache?: Map }} opts
 * @returns {Promise<object>}
 */
async function callShopifyAdminApi(env = process.env, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const cache = opts.cache || shopifyDefaultTokenCache;
  const auth = await getShopifyAdminAccessToken({ env, fetchImpl, cache, forceRefresh: false });
  if (!auth.ok) {
    return { ok: false, missingCredentials: true, missingKeys: auth.missingKeys, auth };
  }

  const runReq = async (tok) => {
    const endpoint = `https://${auth.shopDomain}/admin/api/${auth.apiVersion}${opts.apiPath}`;
    const reqInit = {
      method: opts.method || 'GET',
      headers: {
        'X-Shopify-Access-Token': tok,
        Accept: 'application/json',
        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    };
    const resp = await fetchImpl(endpoint, reqInit);
    const json = await resp.json().catch(() => ({}));
    return { resp, json };
  };

  let attempt = await runReq(auth.token);
  if (attempt.resp.status === 401 && auth.source !== 'static_token') {
    const refreshed = await getShopifyAdminAccessToken({ env, fetchImpl, cache, forceRefresh: true });
    if (refreshed.ok && refreshed.token) {
      attempt = await runReq(refreshed.token);
    }
  }

  return {
    ok: attempt.resp.ok,
    status: attempt.resp.status,
    data: attempt.json,
    auth,
  };
}

/**
 * Create a Shopify Draft Order invoice (API 2026-01) and optionally send invoice email.
 * Returns honest dry_run fallback when dryRun is true or Shopify OAuth credentials are missing.
 * @param {object} env
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
async function createShopifyDraftOrderInvoice(env = process.env, opts = {}) {
  const setupUsd = round2(Math.max(0, parseMoney(opts.setupUsd)));
  const monthlyUsd = round2(Math.max(0, parseMoney(opts.monthlyUsd)));
  const totalUsd =
    opts.totalUsd !== undefined && opts.totalUsd !== null && opts.totalUsd !== ''
      ? round2(Math.max(0, parseMoney(opts.totalUsd)))
      : round2(setupUsd + monthlyUsd);

  if (opts.dryRun === true) {
    return {
      ok: true,
      mode: 'dry_run',
      draftOrderId: null,
      orderId: null,
      invoiceNumber: '',
      invoiceUrl: 'https://rivvak.com/pages/pricing',
      status: 'open',
      setupUsd,
      monthlyUsd,
      totalUsd,
      currency: 'USD',
    };
  }

  const business = String(opts.business || opts.slug || 'Client').trim();
  const slug = String(opts.slug || '').trim();
  const email = String(opts.email || '').trim();
  const scopeSummary = String(opts.scopeSummary || opts.note || '').trim();

  const lineItems = Array.isArray(opts.lineItems) && opts.lineItems.length > 0 ? opts.lineItems : [];
  if (lineItems.length === 0) {
    if (setupUsd > 0) {
      lineItems.push({
        title: `Rivvak Media Project Setup (${business})`,
        price: setupUsd.toFixed(2),
        quantity: 1,
        taxable: false,
      });
    }
    if (monthlyUsd > 0) {
      lineItems.push({
        title: `Rivvak Growth OS Monthly Retainer (${business})`,
        price: monthlyUsd.toFixed(2),
        quantity: 1,
        taxable: false,
      });
    }
    if (lineItems.length === 0) {
      lineItems.push({
        title: `Rivvak Media Project Investment (${business})`,
        price: totalUsd.toFixed(2),
        quantity: 1,
        taxable: false,
      });
    }
  }

  try {
    const createPayload = {
      draft_order: {
        line_items: lineItems,
        ...(email ? { email } : {}),
        note: `Rivvak Media Onboarding${slug ? ` (${slug})` : ''}${scopeSummary ? ` | ${scopeSummary}` : ''}`.slice(0, 500),
        tags: `rivvak-onboarding${slug ? `, client-${slug}` : ''}`,
        use_customer_default_address: true,
      },
    };

    const res = await callShopifyAdminApi(env, {
      method: 'POST',
      apiPath: '/draft_orders.json',
      body: createPayload,
      fetchImpl: opts.fetchImpl,
      cache: opts.cache,
    });

    if (res.missingCredentials) {
      return {
        ok: true,
        mode: 'dry_run',
        reason: 'missing_credentials',
        missingKeys: res.missingKeys,
        draftOrderId: null,
        orderId: null,
        invoiceNumber: '',
        invoiceUrl: 'https://rivvak.com/pages/pricing',
        status: 'open',
        setupUsd,
        monthlyUsd,
        totalUsd,
        currency: 'USD',
      };
    }

    if (!res.ok || !res.data?.draft_order) {
      const errMsg = res.data?.errors
        ? typeof res.data.errors === 'string'
          ? res.data.errors
          : JSON.stringify(res.data.errors)
        : `Shopify Draft Order create failed (HTTP ${res.status || 502})`;
      return {
        ok: false,
        statusCode: res.status && res.status >= 400 ? 502 : 502,
        mode: 'shopify_error',
        error: errMsg,
      };
    }

    const d = res.data.draft_order;
    const draftOrderId = d.id != null ? String(d.id) : null;
    let invoiceSent = false;
    let invoiceEmailError = '';
    let sentAt = null;

    if (opts.sendInvoiceEmail === true && draftOrderId) {
      const sendRes = await callShopifyAdminApi(env, {
        method: 'POST',
        apiPath: `/draft_orders/${encodeURIComponent(draftOrderId)}/send_invoice.json`,
        body: {
          draft_order_invoice: {
            ...(email ? { to: email } : {}),
            subject: `Your Rivvak Media Invoice ${d.name || ''}`.trim(),
            custom_message: `Review your invoice and complete checkout via Shopify. Support: ${OFFICIAL_SUPPORT_EMAIL} or ${OFFICIAL_SUPPORT_PHONE}.`,
          },
        },
        fetchImpl: opts.fetchImpl,
        cache: opts.cache,
      });
      if (sendRes.ok) {
        invoiceSent = true;
        sentAt = new Date().toISOString();
      } else {
        invoiceEmailError = sendRes.data?.errors
          ? JSON.stringify(sendRes.data.errors)
          : `Shopify send_invoice HTTP ${sendRes.status || 502}`;
      }
    }

    const rawStatus = String(d.status || 'open').toLowerCase().trim();
    const orderId = d.order_id != null ? String(d.order_id) : null;
    const normalizedStatus =
      rawStatus === 'completed' || orderId
        ? 'paid'
        : invoiceSent
          ? 'invoice_sent'
          : VALID_INVOICE_STATUSES.has(rawStatus)
            ? rawStatus
            : 'open';

    return {
      ok: true,
      mode: 'live_shopify',
      draftOrderId,
      orderId,
      invoiceNumber: d.name || (draftOrderId ? `#D${draftOrderId}` : ''),
      invoiceUrl: d.invoice_url || 'https://rivvak.com/pages/pricing',
      status: normalizedStatus,
      totalUsd: d.total_price != null ? round2(parseMoney(d.total_price)) : totalUsd,
      setupUsd,
      monthlyUsd,
      currency: String(d.currency || 'USD').toUpperCase(),
      sentAt,
      invoiceEmailSent: invoiceSent,
      ...(invoiceEmailError ? { invoiceEmailError } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: 502,
      mode: 'shopify_error',
      error: err.message || 'Shopify Draft Order request failed',
    };
  }
}

/**
 * Fetch current Shopify Draft Order status (API 2026-01).
 * Returns dry_run when dryRun is true, draftOrderId is missing, or OAuth credentials are absent.
 * @param {object} env
 * @param {string|number|null} draftOrderId
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
async function fetchShopifyDraftOrderStatus(env = process.env, draftOrderId, opts = {}) {
  const idStr = draftOrderId ? String(draftOrderId).trim() : '';
  if (opts.dryRun === true || !idStr) {
    return {
      ok: true,
      mode: 'dry_run',
      draftOrderId: idStr || null,
      orderId: null,
      status: opts.currentStatus || (idStr ? 'open' : 'not_created'),
      paid: opts.currentStatus === 'paid',
      invoiceUrl: opts.invoiceUrl || (idStr ? 'https://rivvak.com/pages/pricing' : ''),
    };
  }

  try {
    const res = await callShopifyAdminApi(env, {
      method: 'GET',
      apiPath: `/draft_orders/${encodeURIComponent(idStr)}.json`,
      fetchImpl: opts.fetchImpl,
      cache: opts.cache,
    });

    if (res.missingCredentials) {
      return {
        ok: true,
        mode: 'dry_run',
        reason: 'missing_credentials',
        missingKeys: res.missingKeys,
        draftOrderId: idStr,
        orderId: null,
        status: opts.currentStatus || 'open',
        paid: opts.currentStatus === 'paid',
      };
    }

    if (!res.ok || !res.data?.draft_order) {
      const errMsg = res.data?.errors
        ? JSON.stringify(res.data.errors)
        : `Shopify Draft Order lookup failed (HTTP ${res.status || 502})`;
      return {
        ok: false,
        statusCode: 502,
        mode: 'shopify_error',
        error: errMsg,
      };
    }

    const d = res.data.draft_order;
    const rawStatus = String(d.status || 'open').toLowerCase().trim();
    const orderId = d.order_id != null ? String(d.order_id) : null;
    const paid = rawStatus === 'completed' || Boolean(orderId);
    const status = paid ? 'paid' : VALID_INVOICE_STATUSES.has(rawStatus) ? rawStatus : 'open';

    return {
      ok: true,
      mode: 'live_shopify',
      draftOrderId: d.id != null ? String(d.id) : idStr,
      orderId,
      invoiceNumber: d.name || '',
      invoiceUrl: d.invoice_url || opts.invoiceUrl || '',
      rawStatus,
      status,
      paid,
      completedAt: d.completed_at || null,
      totalUsd: d.total_price != null ? round2(parseMoney(d.total_price)) : undefined,
      currency: String(d.currency || 'USD').toUpperCase(),
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: 502,
      mode: 'shopify_error',
      error: err.message || 'Shopify Draft Order sync failed',
    };
  }
}

function maskSecretTail(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  return `••••${s.slice(-4)}`;
}

function sanitizeStripeConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') {
    return {
      publishableKey: '',
      paymentLink: '',
      hasSecretKey: false,
      secretKeyMask: '',
      hasWebhookSecret: false,
      webhookSecretMask: '',
      connected: false,
      updatedAt: null,
    };
  }
  const publishableKey = String(cfg.publishableKey || '').trim();
  const paymentLink = String(cfg.paymentLink || '').trim();
  const hasSecretKey = Boolean(String(cfg.secretKey || '').trim());
  const hasWebhookSecret = Boolean(String(cfg.webhookSecret || '').trim());
  return {
    publishableKey,
    paymentLink,
    hasSecretKey,
    secretKeyMask: maskSecretTail(cfg.secretKey),
    hasWebhookSecret,
    webhookSecretMask: maskSecretTail(cfg.webhookSecret),
    connected: Boolean(publishableKey || hasSecretKey || paymentLink),
    updatedAt: cfg.updatedAt || null,
  };
}

function sanitizeClientForResponse(client) {
  if (!client || typeof client !== 'object') return client;
  if (!client.stripeConfig) return client;
  return {
    ...client,
    stripeConfig: sanitizeStripeConfig(client.stripeConfig),
  };
}

function sanitizeClientsMap(clientsMap = {}) {
  const out = {};
  for (const [slug, client] of Object.entries(clientsMap || {})) {
    out[slug] = sanitizeClientForResponse(client);
  }
  return out;
}

function mergePreservedStripeConfig(prevCfg, incomingCfg) {
  if (!incomingCfg && !prevCfg) return undefined;
  const prev = prevCfg && typeof prevCfg === 'object' ? prevCfg : {};
  const inc = incomingCfg && typeof incomingCfg === 'object' ? incomingCfg : {};
  return {
    publishableKey: inc.publishableKey !== undefined ? String(inc.publishableKey || '').trim() : String(prev.publishableKey || '').trim(),
    paymentLink: inc.paymentLink !== undefined ? String(inc.paymentLink || '').trim() : String(prev.paymentLink || '').trim(),
    secretKey: prev.secretKey || '',
    webhookSecret: prev.webhookSecret || '',
    updatedAt: inc.updatedAt || prev.updatedAt || null,
  };
}

/**
 * Clean a tracked storefront pathname and collapse external origins.
 */
function cleanAnalyticsPath(rawPath) {
  let s = String(rawPath || '/').trim();
  if (!s) return '/';
  if (/^https?:\/\//i.test(s)) {
    try {
      const parsed = new URL(s);
      s = parsed.pathname || '/';
    } catch (_) {
      s = '/';
    }
  }
  const qIdx = s.indexOf('?');
  if (qIdx !== -1) s = s.slice(0, qIdx);
  const hIdx = s.indexOf('#');
  if (hIdx !== -1) s = s.slice(0, hIdx);
  if (!s.startsWith('/')) s = `/${s}`;
  if (s.length > 180) s = s.slice(0, 180);
  return s || '/';
}

/**
 * Infer a normalized Rivvak client slug from explicit payload fields or path.
 */
function inferAnalyticsClientSlug(rawClient, cleanPath = '/') {
  const explicit = String(rawClient || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (explicit && explicit !== 'all') return explicit;
  const p = String(cleanPath || '/').toLowerCase();
  if (p.includes('/demo/pool') || p.includes('blue-diamond')) return 'blue-diamond-pools';
  if (p.includes('/demo/gym') || p.includes('luxe-fitness')) return 'luxe-fitness';
  if (p.includes('/demo/electric') || p.includes('/demo/powerwash') || p.includes('vortex')) return 'vortex-electric';
  if (p.includes('/client')) return 'client-portal';
  return 'rivvak';
}

/**
 * Infer normalized acquisition source channel from UTM tags or HTTP referrer.
 */
function inferAnalyticsSource(payload = {}, req = null) {
  const explicit = String(payload.source || payload.utmSource || '').trim();
  const lowExplicit = explicit.toLowerCase();
  if (lowExplicit) {
    if (lowExplicit.includes('google') && (lowExplicit.includes('cpc') || lowExplicit.includes('ads'))) return 'Google Ads';
    if (lowExplicit.includes('google')) return 'Organic Search';
    if (lowExplicit.includes('facebook') || lowExplicit.includes('instagram') || lowExplicit.includes('meta') || lowExplicit === 'fb' || lowExplicit === 'ig') return 'Meta / IG';
    if (lowExplicit.includes('tiktok') || lowExplicit === 'tt') return 'TikTok';
    if (lowExplicit === 'direct') return 'Direct';
    return explicit.slice(0, 60);
  }
  const ref = String(payload.referrer || req?.headers?.referer || '').trim().toLowerCase();
  if (!ref) return 'Direct';
  let host = ref;
  if (/^https?:\/\//i.test(ref)) {
    try {
      host = new URL(ref).hostname.toLowerCase();
    } catch (_) {
      host = ref;
    }
  }
  if (!host || host.includes('rivvak.com') || host.includes('myshopify.com') || host.includes('localhost') || host.includes('127.0.0.1')) {
    return 'Direct';
  }
  if (host.includes('google.') || host.includes('bing.com') || host.includes('duckduckgo.') || host.includes('yahoo.')) {
    return 'Organic Search';
  }
  if (host.includes('instagram.') || host.includes('facebook.') || host.includes('fb.') || host.includes('l.instagram.')) {
    return 'Meta / IG';
  }
  if (host.includes('tiktok.')) return 'TikTok';
  return `Referral (${host.slice(0, 48)})`;
}

/**
 * Infer normalized device bucket from explicit value or User-Agent header.
 */
function inferAnalyticsDevice(rawDevice, req = null) {
  const d = String(rawDevice || '').trim().toLowerCase();
  if (d === 'mobile' || d === 'desktop' || d === 'tablet') return d;
  const ua = String(req?.headers?.['user-agent'] || '').toLowerCase();
  if (/ipad|tablet|playbook|silk/i.test(ua)) return 'tablet';
  if (/mobi|iphone|android/i.test(ua)) return 'mobile';
  return 'desktop';
}

function ensureAnalyticsDayBucket(container, key) {
  if (!container[key] || typeof container[key] !== 'object') {
    container[key] = {
      pageviews: 0,
      engaged: 0,
      conversions: 0,
      clicks: 0,
      anonSessions: 0,
      anonUsers: 0,
      anonEngaged: 0,
      sessionIds: [],
      visitorIds: [],
      engagedSessionIds: [],
      pages: {},
      sources: {},
      devices: { mobile: 0, desktop: 0, tablet: 0 },
      clients: {},
    };
  }
  const b = container[key];
  if (!Array.isArray(b.sessionIds)) b.sessionIds = [];
  if (!Array.isArray(b.visitorIds)) b.visitorIds = [];
  if (!Array.isArray(b.engagedSessionIds)) b.engagedSessionIds = [];
  if (!b.pages || typeof b.pages !== 'object') b.pages = {};
  if (!b.sources || typeof b.sources !== 'object') b.sources = {};
  if (!b.devices || typeof b.devices !== 'object') b.devices = { mobile: 0, desktop: 0, tablet: 0 };
  if (!b.clients || typeof b.clients !== 'object') b.clients = {};
  return b;
}

function ensureClientDayBucket(dayBucket, clientSlug) {
  if (!dayBucket.clients[clientSlug] || typeof dayBucket.clients[clientSlug] !== 'object') {
    dayBucket.clients[clientSlug] = {
      pageviews: 0,
      engaged: 0,
      conversions: 0,
      clicks: 0,
      anonSessions: 0,
      anonUsers: 0,
      anonEngaged: 0,
      sessionIds: [],
      visitorIds: [],
      engagedSessionIds: [],
      pages: {},
      sources: {},
      devices: { mobile: 0, desktop: 0, tablet: 0 },
    };
  }
  const c = dayBucket.clients[clientSlug];
  if (!Array.isArray(c.sessionIds)) c.sessionIds = [];
  if (!Array.isArray(c.visitorIds)) c.visitorIds = [];
  if (!Array.isArray(c.engagedSessionIds)) c.engagedSessionIds = [];
  if (!c.pages || typeof c.pages !== 'object') c.pages = {};
  if (!c.sources || typeof c.sources !== 'object') c.sources = {};
  if (!c.devices || typeof c.devices !== 'object') c.devices = { mobile: 0, desktop: 0, tablet: 0 };
  return c;
}

function pushBoundedUnique(arr, id, limit = MAX_ANALYTICS_DAILY_IDS) {
  if (!id || typeof id !== 'string') return false;
  if (arr.includes(id)) return false;
  if (arr.length < limit) {
    arr.push(id);
    return true;
  }
  return false;
}

function incrementBoundedMap(mapObj, key, maxKeys = 50) {
  if (!key) return;
  if (Object.prototype.hasOwnProperty.call(mapObj, key)) {
    mapObj[key] = Number(mapObj[key] || 0) + 1;
    return;
  }
  if (Object.keys(mapObj).length < maxKeys) {
    mapObj[key] = 1;
  } else {
    mapObj['Other'] = Number(mapObj['Other'] || 0) + 1;
  }
}

/**
 * Record one first-party analytics beacon event into store.analytics (retaining max 180 UTC days).
 * @param {object} store
 * @param {object} payload
 * @param {http.IncomingMessage|null} req
 */
function recordAnalyticsEvent(store, payload = {}, req = null) {
  if (!store.analytics || typeof store.analytics !== 'object') {
    store.analytics = { days: {}, recentEvents: [], updatedAt: null };
  }
  if (!store.analytics.days || typeof store.analytics.days !== 'object') {
    store.analytics.days = {};
  }
  if (!Array.isArray(store.analytics.recentEvents)) {
    store.analytics.recentEvents = [];
  }

  const rawType = String(payload.type || 'pageview').trim().toLowerCase();
  const type = ['pageview', 'engaged', 'conversion', 'lead', 'click'].includes(rawType) ? rawType : 'pageview';
  const normalizedType = type === 'lead' ? 'conversion' : type;
  const cleanPath = cleanAnalyticsPath(payload.path || payload.pageUrl || '/');
  const clientSlug = inferAnalyticsClientSlug(payload.client, cleanPath);
  const source = inferAnalyticsSource(payload, req);
  const device = inferAnalyticsDevice(payload.device, req);
  const sessionId = String(payload.sessionId || '').trim().slice(0, 64);
  const visitorId = String(payload.visitorId || '').trim().slice(0, 64);
  const label = String(payload.label || '').trim().slice(0, 80);

  const nowIso = new Date().toISOString();
  const dayKey = nowIso.slice(0, 10);
  const dayBucket = ensureAnalyticsDayBucket(store.analytics.days, dayKey);
  const clientBucket = ensureClientDayBucket(dayBucket, clientSlug);

  const applyToTarget = (target) => {
    if (sessionId) {
      pushBoundedUnique(target.sessionIds, sessionId, MAX_ANALYTICS_DAILY_IDS);
    } else if (normalizedType === 'pageview') {
      target.anonSessions = Number(target.anonSessions || 0) + 1;
    }

    if (visitorId) {
      pushBoundedUnique(target.visitorIds, visitorId, MAX_ANALYTICS_DAILY_IDS);
    } else if (normalizedType === 'pageview') {
      target.anonUsers = Number(target.anonUsers || 0) + 1;
    }

    if (normalizedType === 'pageview') {
      target.pageviews = Number(target.pageviews || 0) + 1;
      incrementBoundedMap(target.pages, cleanPath, 50);
      incrementBoundedMap(target.sources, source, 25);
      target.devices[device] = Number(target.devices[device] || 0) + 1;
    } else if (normalizedType === 'engaged') {
      if (sessionId) {
        const added = pushBoundedUnique(target.engagedSessionIds, sessionId, MAX_ANALYTICS_DAILY_IDS);
        if (added) target.engaged = Number(target.engaged || 0) + 1;
      } else {
        target.anonEngaged = Number(target.anonEngaged || 0) + 1;
        target.engaged = Number(target.engaged || 0) + 1;
      }
    } else if (normalizedType === 'conversion') {
      target.conversions = Number(target.conversions || 0) + 1;
    } else if (normalizedType === 'click') {
      target.clicks = Number(target.clicks || 0) + 1;
    }
  };

  applyToTarget(dayBucket);
  applyToTarget(clientBucket);

  store.analytics.recentEvents.unshift({
    at: nowIso,
    type: normalizedType,
    path: cleanPath,
    client: clientSlug,
    source,
    device,
    label,
  });
  if (store.analytics.recentEvents.length > 50) {
    store.analytics.recentEvents = store.analytics.recentEvents.slice(0, 50);
  }
  store.analytics.updatedAt = nowIso;

  const allDayKeys = Object.keys(store.analytics.days).sort();
  if (allDayKeys.length > MAX_ANALYTICS_DAYS) {
    const pruneCount = allDayKeys.length - MAX_ANALYTICS_DAYS;
    for (let i = 0; i < pruneCount; i++) {
      delete store.analytics.days[allDayKeys[i]];
    }
  }

  return { day: dayKey, type: normalizedType, path: cleanPath, client: clientSlug, source, device };
}

/**
 * Aggregate stored first-party analytics over 7d, 30d, or 90d (optionally filtered by client slug).
 */
function aggregateFirstPartyAnalytics(store, rangeKey = '30d', clientFilter = 'all') {
  const daysMap = store?.analytics?.days && typeof store.analytics.days === 'object' ? store.analytics.days : {};
  const dayCount = rangeKey === '7d' ? 7 : rangeKey === '90d' ? 90 : 30;
  const filterSlug = String(clientFilter || 'all').trim().toLowerCase();

  const dates = [];
  const now = new Date();
  for (let offset = dayCount - 1; offset >= 0; offset--) {
    const dt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - offset));
    dates.push(dt.toISOString().slice(0, 10));
  }

  let pageviews = 0;
  let sessions = 0;
  let engagedSessions = 0;
  let totalUsers = 0;
  let conversions = 0;
  let clicks = 0;
  const pageTotals = {};
  const sourceTotals = {};
  const deviceTotals = { mobile: 0, desktop: 0, tablet: 0 };
  const byClient = {};
  const dailySeries = [];

  for (const dateKey of dates) {
    const rawDay = daysMap[dateKey];
    let dayTarget = rawDay || null;
    if (rawDay && filterSlug && filterSlug !== 'all') {
      dayTarget = rawDay.clients && rawDay.clients[filterSlug] ? rawDay.clients[filterSlug] : null;
    }

    if (rawDay && rawDay.clients && typeof rawDay.clients === 'object') {
      for (const [cSlug, cBucket] of Object.entries(rawDay.clients)) {
        if (!byClient[cSlug]) {
          byClient[cSlug] = { pageviews: 0, sessions: 0, engagedSessions: 0, totalUsers: 0, conversions: 0, clicks: 0 };
        }
        const cSessions = (Array.isArray(cBucket.sessionIds) ? cBucket.sessionIds.length : 0) + Number(cBucket.anonSessions || 0);
        const cUsers = (Array.isArray(cBucket.visitorIds) ? cBucket.visitorIds.length : 0) + Number(cBucket.anonUsers || 0);
        const cEngagedRaw =
          (Array.isArray(cBucket.engagedSessionIds) ? cBucket.engagedSessionIds.length : 0) +
          Number(cBucket.anonEngaged || 0);
        const cEngaged = Math.min(cSessions, Math.max(cEngagedRaw, Number(cBucket.engaged || 0)));
        byClient[cSlug].pageviews += Number(cBucket.pageviews || 0);
        byClient[cSlug].sessions += cSessions;
        byClient[cSlug].totalUsers += cUsers;
        byClient[cSlug].engagedSessions += cEngaged;
        byClient[cSlug].conversions += Number(cBucket.conversions || 0);
        byClient[cSlug].clicks += Number(cBucket.clicks || 0);
      }
    }

    const dSessions = dayTarget
      ? (Array.isArray(dayTarget.sessionIds) ? dayTarget.sessionIds.length : 0) + Number(dayTarget.anonSessions || 0)
      : 0;
    const dUsers = dayTarget
      ? (Array.isArray(dayTarget.visitorIds) ? dayTarget.visitorIds.length : 0) + Number(dayTarget.anonUsers || 0)
      : 0;
    const dEngagedRaw = dayTarget
      ? (Array.isArray(dayTarget.engagedSessionIds) ? dayTarget.engagedSessionIds.length : 0) + Number(dayTarget.anonEngaged || 0)
      : 0;
    const dEngaged = Math.min(dSessions, Math.max(dEngagedRaw, Number(dayTarget?.engaged || 0)));
    const dPageviews = dayTarget ? Number(dayTarget.pageviews || 0) : 0;
    const dConversions = dayTarget ? Number(dayTarget.conversions || 0) : 0;
    const dClicks = dayTarget ? Number(dayTarget.clicks || 0) : 0;

    pageviews += dPageviews;
    sessions += dSessions;
    engagedSessions += dEngaged;
    totalUsers += dUsers;
    conversions += dConversions;
    clicks += dClicks;

    if (dayTarget) {
      for (const [p, cnt] of Object.entries(dayTarget.pages || {})) {
        pageTotals[p] = (pageTotals[p] || 0) + Number(cnt || 0);
      }
      for (const [src, cnt] of Object.entries(dayTarget.sources || {})) {
        sourceTotals[src] = (sourceTotals[src] || 0) + Number(cnt || 0);
      }
      deviceTotals.mobile += Number(dayTarget.devices?.mobile || 0);
      deviceTotals.desktop += Number(dayTarget.devices?.desktop || 0);
      deviceTotals.tablet += Number(dayTarget.devices?.tablet || 0);
    }

    dailySeries.push({
      date: dateKey,
      label: `${dateKey.slice(5, 7)}/${dateKey.slice(8, 10)}`,
      sessions: dSessions,
      engagedSessions: dEngaged,
      pageviews: dPageviews,
      totalUsers: dUsers,
      conversions: dConversions,
      clicks: dClicks,
    });
  }

  for (const metrics of Object.values(byClient)) {
    metrics.engagementRate = metrics.sessions > 0 ? Number(((metrics.engagedSessions / metrics.sessions) * 100).toFixed(2)) : 0;
  }

  const sortPairs = (obj, labelKey) =>
    Object.entries(obj)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([k, count]) => ({ [labelKey]: k, count }));

  return {
    connected: true,
    range: `${dayCount}d`,
    client: filterSlug || 'all',
    sessions,
    engagedSessions,
    engagementRate: sessions > 0 ? Number(((engagedSessions / sessions) * 100).toFixed(2)) : 0,
    pageviews,
    totalUsers,
    conversions,
    clicks,
    dailySeries,
    topPages: sortPairs(pageTotals, 'path'),
    topSources: sortPairs(sourceTotals, 'source'),
    devices: deviceTotals,
    byClient,
    recentEvents: (store?.analytics?.recentEvents || []).slice(0, 20),
    updatedAt: store?.analytics?.updatedAt || null,
  };
}

/**
 * Parse a Google Service Account JSON string (supports raw JSON or base64-encoded JSON).
 */
function parseGoogleServiceAccountJson(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let text = raw.trim();
  if (!text) return null;
  if (!text.startsWith('{')) {
    try {
      text = Buffer.from(text, 'base64').toString('utf8').trim();
    } catch (_) {
      return null;
    }
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed.client_email || !parsed.private_key) return null;
    parsed.private_key = String(parsed.private_key).replace(/\\n/g, '\n');
    return parsed;
  } catch (_) {
    return null;
  }
}

/**
 * Exchange a signed RSA-SHA256 JWT assertion for a short-lived Google OAuth2 access token (zero deps).
 */
async function getGoogleServiceAccessToken(env, scopes, fetchImpl, cache) {
  const rawJson = String(env.GA4_SERVICE_ACCOUNT_JSON || env.GOOGLE_SERVICE_ACCOUNT_JSON || '').trim();
  const sa = parseGoogleServiceAccountJson(rawJson);
  if (!sa) return { ok: false, error: 'Missing or invalid Service Account JSON' };

  const scopeKey = `google_token:${sa.client_email}:${scopes.join(',')}`;
  const cached = cache.get(scopeKey);
  if (cached && cached.expiresAt > Date.now() + 60 * 1000) {
    return { ok: true, accessToken: cached.accessToken };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claimB64 = Buffer.from(
    JSON.stringify({
      iss: sa.client_email,
      scope: scopes.join(' '),
      aud: sa.token_uri || 'https://oauth2.googleapis.com/token',
      exp: nowSec + 3600,
      iat: nowSec,
    })
  ).toString('base64url');
  const signingInput = `${headerB64}.${claimB64}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  const signatureB64 = signer.sign(sa.private_key, 'base64url');
  const assertion = `${signingInput}.${signatureB64}`;

  const tokenUrl = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const body = `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${encodeURIComponent(assertion)}`;
  const res = await fetchImpl(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.access_token) {
    return { ok: false, error: json?.error_description || json?.error || `Google OAuth HTTP ${res.status}` };
  }
  const expiresInMs = Number(json.expires_in || 3600) * 1000;
  cache.set(scopeKey, { accessToken: json.access_token, expiresAt: Date.now() + expiresInMs });
  return { ok: true, accessToken: json.access_token };
}

/**
 * Fetch live GA4 Data API v1beta report when GA4_PROPERTY_ID and Service Account JSON are configured.
 */
async function fetchLiveGa4Overview(env, rangeKey, fetchImpl, cache) {
  const propertyId = String(env.GA4_PROPERTY_ID || '').trim().replace(/^properties\//, '');
  const saRaw = String(env.GA4_SERVICE_ACCOUNT_JSON || env.GOOGLE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!propertyId || !saRaw) {
    return { connected: false, reason: 'missing_credentials' };
  }
  const dayCount = rangeKey === '7d' ? 7 : rangeKey === '90d' ? 90 : 30;
  try {
    const auth = await getGoogleServiceAccessToken(env, ['https://www.googleapis.com/auth/analytics.readonly'], fetchImpl, cache);
    if (!auth.ok) return { connected: false, error: auth.error };

    const res = await fetchImpl(`https://analyticsdata.googleapis.com/v1beta/properties/${encodeURIComponent(propertyId)}:runReport`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        dateRanges: [{ startDate: `${dayCount}daysAgo`, endDate: 'today' }],
        dimensions: [{ name: 'date' }],
        metrics: [
          { name: 'engagedSessions' },
          { name: 'engagementRate' },
          { name: 'sessions' },
          { name: 'totalUsers' },
          { name: 'conversions' },
          { name: 'screenPageViews' },
        ],
        orderBys: [{ dimension: { dimensionName: 'date' } }],
      }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      return { connected: false, error: json?.error?.message || `GA4 API HTTP ${res.status}` };
    }
    const rows = Array.isArray(json?.rows) ? json.rows : [];
    let engagedSessions = 0;
    let sessions = 0;
    let totalUsers = 0;
    let conversions = 0;
    let pageviews = 0;
    const dailySeries = rows.map((row) => {
      const rawDate = row.dimensionValues?.[0]?.value || '';
      const dateIso = rawDate.length === 8 ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}` : rawDate;
      const vals = row.metricValues || [];
      const eng = Number(vals[0]?.value || 0);
      const ses = Number(vals[2]?.value || 0);
      const usr = Number(vals[3]?.value || 0);
      const conv = Number(vals[4]?.value || 0);
      const pv = Number(vals[5]?.value || 0);
      engagedSessions += eng;
      sessions += ses;
      totalUsers += usr;
      conversions += conv;
      pageviews += pv;
      return {
        date: dateIso,
        label: dateIso.length >= 10 ? `${dateIso.slice(5, 7)}/${dateIso.slice(8, 10)}` : dateIso,
        engagedSessions: eng,
        sessions: ses,
        totalUsers: usr,
        conversions: conv,
        pageviews: pv,
      };
    });
    const engagementRate = sessions > 0 ? Number(((engagedSessions / sessions) * 100).toFixed(2)) : 0;
    return {
      connected: true,
      propertyId,
      engagedSessions,
      engagementRate,
      sessions,
      totalUsers,
      conversions,
      pageviews,
      dailySeries,
    };
  } catch (err) {
    return { connected: false, error: err.message || 'GA4 fetch failed' };
  }
}

/**
 * Fetch live Google Search Console Search Analytics when GSC_SITE_URL and Service Account JSON are configured.
 */
async function fetchLiveGscOverview(env, rangeKey, fetchImpl, cache) {
  const siteUrl = String(env.GSC_SITE_URL || '').trim();
  const saRaw = String(env.GOOGLE_SERVICE_ACCOUNT_JSON || env.GA4_SERVICE_ACCOUNT_JSON || '').trim();
  if (!siteUrl || !saRaw) {
    return { connected: false, reason: 'missing_credentials', siteUrlConfigured: Boolean(siteUrl) };
  }
  const dayCount = rangeKey === '7d' ? 7 : rangeKey === '90d' ? 90 : 30;
  const endDt = new Date();
  const startDt = new Date(endDt.getTime() - dayCount * 86400000);
  const startDate = startDt.toISOString().slice(0, 10);
  const endDate = endDt.toISOString().slice(0, 10);

  try {
    const auth = await getGoogleServiceAccessToken(env, ['https://www.googleapis.com/auth/webmasters.readonly'], fetchImpl, cache);
    if (!auth.ok) return { connected: false, siteUrl, error: auth.error };

    const res = await fetchImpl(
      `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${auth.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ startDate, endDate, dimensions: ['date'] }),
      }
    );
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      return { connected: false, siteUrl, error: json?.error?.message || `GSC API HTTP ${res.status}` };
    }
    const rows = Array.isArray(json?.rows) ? json.rows : [];
    let clicks = 0;
    let impressions = 0;
    const dailySeries = rows.map((r) => {
      clicks += Number(r.clicks || 0);
      impressions += Number(r.impressions || 0);
      const d = r.keys?.[0] || '';
      return {
        date: d,
        label: d.length >= 10 ? `${d.slice(5, 7)}/${d.slice(8, 10)}` : d,
        clicks: Number(r.clicks || 0),
        impressions: Number(r.impressions || 0),
        ctr: Number(((r.ctr || 0) * 100).toFixed(2)),
        position: Number((r.position || 0).toFixed(1)),
      };
    });
    return {
      connected: true,
      siteUrl,
      clicks,
      impressions,
      ctr: impressions > 0 ? Number(((clicks / impressions) * 100).toFixed(2)) : 0,
      dailySeries,
    };
  } catch (err) {
    return { connected: false, siteUrl, error: err.message || 'GSC fetch failed' };
  }
}

/**
 * Fetch live Meta IG & Ads insights when META_ACCESS_TOKEN and IG/Ad IDs are configured.
 */
async function fetchLiveMetaOverview(env, rangeKey, fetchImpl) {
  const token = String(env.META_ACCESS_TOKEN || '').trim();
  const igId = String(env.META_IG_USER_ID || '').trim();
  const adIdRaw = String(env.META_AD_ACCOUNT_ID || '').trim();
  if (!token || (!igId && !adIdRaw)) {
    return { connected: false, reason: 'missing_credentials' };
  }
  const datePreset = rangeKey === '7d' ? 'last_7d' : rangeKey === '90d' ? 'last_90d' : 'last_30d';
  const out = { connected: false, followers: 0, engagement: 0, impressions: 0, clicks: 0, spend: 0 };
  try {
    if (igId) {
      const igRes = await fetchImpl(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(igId)}?fields=followers_count,media_count,username&access_token=${encodeURIComponent(token)}`
      );
      const igJson = await igRes.json().catch(() => null);
      if (igRes.ok && igJson && !igJson.error) {
        out.connected = true;
        out.followers = Number(igJson.followers_count || 0);
        out.mediaCount = Number(igJson.media_count || 0);
        out.username = igJson.username || '';
      } else if (igJson?.error) {
        out.error = igJson.error.message;
      }
    }
    if (adIdRaw) {
      const adAccountId = adIdRaw.startsWith('act_') ? adIdRaw : `act_${adIdRaw}`;
      const adsRes = await fetchImpl(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(adAccountId)}/insights?fields=impressions,clicks,spend,reach&date_preset=${datePreset}&access_token=${encodeURIComponent(token)}`
      );
      const adsJson = await adsRes.json().catch(() => null);
      if (adsRes.ok && Array.isArray(adsJson?.data) && adsJson.data[0]) {
        const row = adsJson.data[0];
        out.connected = true;
        out.impressions = Number(row.impressions || 0);
        out.clicks = Number(row.clicks || 0);
        out.spend = Number(row.spend || 0);
        out.reach = Number(row.reach || 0);
        out.engagement = Number(row.clicks || 0);
      } else if (adsJson?.error && !out.error) {
        out.error = adsJson.error.message;
      }
    }
    return out;
  } catch (err) {
    return { connected: false, error: err.message || 'Meta Graph fetch failed' };
  }
}

/**
 * Fetch active Stripe recurring subscription MRR when STRIPE_SECRET_KEY is configured.
 */
async function fetchLiveStripeOverview(env, fetchImpl) {
  const key = String(env.STRIPE_SECRET_KEY || '').trim();
  if (!key) return { connected: false, reason: 'missing_credentials' };
  try {
    const res = await fetchImpl('https://api.stripe.com/v1/subscriptions?status=active&limit=100', {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}` },
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      return { connected: false, error: json?.error?.message || `Stripe HTTP ${res.status}` };
    }
    const items = Array.isArray(json?.data) ? json.data : [];
    let mrr = 0;
    for (const sub of items) {
      for (const item of sub.items?.data || []) {
        const amountCents = Number(item.price?.unit_amount || 0) * Number(item.quantity || 1);
        const interval = item.price?.recurring?.interval || 'month';
        const monthlyDollars = interval === 'year' ? amountCents / 100 / 12 : amountCents / 100;
        mrr += monthlyDollars;
      }
    }
    return {
      connected: true,
      activeSubscriptions: items.length,
      mrr: Number(mrr.toFixed(2)),
    };
  } catch (err) {
    return { connected: false, error: err.message || 'Stripe fetch failed' };
  }
}

/**
 * Build complete Partner Dashboard analytics overview (1st-party always live + 5-min cached external connectors).
 */
async function buildAnalyticsOverview({ store, env, range = '30d', client = 'all', refresh = false, fetchImpl = globalThis.fetch, cache = new Map() }) {
  const firstParty = aggregateFirstPartyAnalytics(store, range, client);

  const cachedRun = async (key, fn) => {
    if (!refresh) {
      const hit = cache.get(key);
      if (hit && hit.expiresAt > Date.now()) {
        return hit.value;
      }
    }
    const value = await fn();
    cache.set(key, { value, expiresAt: Date.now() + ANALYTICS_CACHE_TTL_MS });
    return value;
  };

  const clientStripeSecret =
    client && client !== 'all' ? String(store?.clients?.[client]?.stripeConfig?.secretKey || '').trim() : '';
  const resolveStripeOverview = () => {
    if (clientStripeSecret) {
      return fetchLiveStripeOverview({ ...env, STRIPE_SECRET_KEY: clientStripeSecret }, fetchImpl);
    }
    if (String(env.STRIPE_SECRET_KEY || '').trim()) {
      return fetchLiveStripeOverview(env, fetchImpl);
    }
    return Promise.resolve({ connected: false, mode: 'client_owned', reason: 'client_portal_managed' });
  };

  const [ga4, gsc, meta, stripe] = await Promise.all([
    cachedRun(`ga4:${range}`, () => fetchLiveGa4Overview(env, range, fetchImpl, cache)),
    cachedRun(`gsc:${range}`, () => fetchLiveGscOverview(env, range, fetchImpl, cache)),
    cachedRun(`meta:${range}`, () => fetchLiveMetaOverview(env, range, fetchImpl)),
    clientStripeSecret
      ? cachedRun(`stripe:client:${client}`, resolveStripeOverview)
      : cachedRun(`stripe:active`, resolveStripeOverview),
  ]);

  const leadsList = Array.isArray(store?.publicLeads) ? store.publicLeads : [];
  const sevenDaysAgoMs = Date.now() - 7 * 86400000;
  let recent7dLeads = 0;
  const leadsByStatus = {};
  for (const ld of leadsList) {
    const st = String(ld.status || 'new').toLowerCase();
    leadsByStatus[st] = (leadsByStatus[st] || 0) + 1;
    const ts = Date.parse(ld.createdAt || '');
    if (Number.isFinite(ts) && ts >= sevenDaysAgoMs) recent7dLeads++;
  }

  const clientEntries = Object.values(store?.clients || {});
  let activeClients = 0;
  let activeMrr = 0;
  for (const cl of clientEntries) {
    if (String(cl.status || '').toLowerCase() === 'active') activeClients++;
    activeMrr += Number(cl.retainer || 0);
  }

  return {
    ok: true,
    range: firstParty.range,
    client: firstParty.client,
    firstParty,
    ga4,
    gsc,
    meta,
    stripe,
    leads: {
      total: leadsList.length,
      recent7d: recent7dLeads,
      byStatus: leadsByStatus,
    },
    crm: {
      totalClients: clientEntries.length,
      activeClients,
      activeMrr,
    },
    integrationsSummary: buildIntegrationsStatus(env).summary,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Render the dark-obsidian Rivvak Media status HTML dashboard for GET /.
 */
function renderStatusDashboardHtml({ uptimeSeconds, clientsCount, publicLeadsCount, smtpConfigured }) {
  const smtpLabel = smtpConfigured ? 'Configured' : 'Dry-Run';
  const smtpClass = smtpConfigured ? 'badge-ok' : 'badge-warn';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Rivvak Media — Cloud Automation Engine</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background: #09090B;
      color: #F4F4F5;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .card {
      width: 100%;
      max-width: 680px;
      background: #111114;
      border: 1px solid #27272A;
      border-radius: 16px;
      padding: 32px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.55);
    }
    .top {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 20px;
    }
    .brand {
      font-size: 12px;
      letter-spacing: 0.14em;
      text-transform: uppercase;
      color: #A1A1AA;
      font-weight: 600;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 6px 12px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.08em;
      background: rgba(16, 185, 129, 0.14);
      color: #34D399;
      border: 1px solid rgba(16, 185, 129, 0.35);
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #10B981;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 24px;
      line-height: 1.25;
      color: #FFFFFF;
    }
    p.sub {
      margin: 0 0 24px;
      color: #A1A1AA;
      font-size: 14px;
      line-height: 1.5;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
      gap: 12px;
      margin-bottom: 24px;
    }
    .metric {
      background: #09090B;
      border: 1px solid #27272A;
      border-radius: 12px;
      padding: 14px 16px;
    }
    .metric-label {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: #71717A;
      margin-bottom: 6px;
    }
    .metric-val {
      font-size: 20px;
      font-weight: 700;
      color: #FAFAFA;
    }
    .badge-ok { color: #34D399; }
    .badge-warn { color: #FBBF24; }
    .links {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      padding-top: 20px;
      border-top: 1px solid #27272A;
    }
    a.btn {
      display: inline-flex;
      align-items: center;
      padding: 10px 16px;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 600;
      text-decoration: none;
      border: 1px solid #27272A;
      color: #FAFAFA;
      background: #18181B;
    }
    a.btn-primary {
      background: #0F766E;
      border-color: #0F766E;
      color: #FFFFFF;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="top">
      <span class="brand">Rivvak Media Cloud</span>
      <span class="pill"><span class="dot"></span> ONLINE</span>
    </div>
    <h1>Rivvak Media — Cloud Automation Engine</h1>
    <p class="sub">Zero-dependency multi-tenant CRM, public intake, transactional dispatch, and 24/7 automation scheduler.</p>
    <section class="grid">
      <div class="metric">
        <div class="metric-label">Version</div>
        <div class="metric-val">${escapeHtml(SERVICE_VERSION)}</div>
      </div>
      <div class="metric">
        <div class="metric-label">Uptime</div>
        <div class="metric-val">${escapeHtml(uptimeSeconds)}s</div>
      </div>
      <div class="metric">
        <div class="metric-label">Active Clients</div>
        <div class="metric-val">${escapeHtml(clientsCount)}</div>
      </div>
      <div class="metric">
        <div class="metric-label">Public Leads</div>
        <div class="metric-val">${escapeHtml(publicLeadsCount)}</div>
      </div>
      <div class="metric">
        <div class="metric-label">SMTP Status</div>
        <div class="metric-val ${smtpClass}">${escapeHtml(smtpLabel)}</div>
      </div>
    </section>
    <nav class="links">
      <a class="btn btn-primary" href="/api/health">Health JSON (/api/health)</a>
      <a class="btn" href="https://rivvak.com/" rel="noopener noreferrer">Rivvak Media Studio</a>
    </nav>
  </main>
</body>
</html>`;
}

/**
 * Determine whether an HTTP Origin header is allowed for CORS.
 * @param {string|undefined} origin
 * @param {object} env
 * @returns {boolean}
 */
function isAllowedOrigin(origin, env = process.env) {
  if (!origin || typeof origin !== 'string') return false;
  const cleaned = origin.trim().replace(/\/+$/, '');
  if (cleaned === 'https://rivvak.com' || cleaned === 'https://www.rivvak.com' || cleaned === 'https://fdguvq-yv.myshopify.com') {
    return true;
  }
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(cleaned)) {
    return true;
  }
  const extra = (env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return extra.includes(cleaned);
}

/**
 * Attach strict CORS headers when origin is allowed.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {object} env
 * @returns {boolean} True if request had an Origin that was rejected.
 */
function applyCors(req, res, env = process.env) {
  const origin = req.headers.origin;
  if (!origin) return false;
  if (!isAllowedOrigin(origin, env)) {
    return true;
  }
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Rivvak-Token');
  res.setHeader('Access-Control-Max-Age', '86400');
  return false;
}

/**
 * Send JSON HTTP response.
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {object} payload
 * @param {Record<string, string>} extraHeaders
 */
function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * Send HTML HTTP response.
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {string} html
 */
function sendHtml(res, statusCode, html) {
  const body = String(html);
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Send plain text HTTP response.
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {string} text
 */
function sendText(res, statusCode, text) {
  const body = String(text);
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Read request body up to MAX_BODY_BYTES and parse JSON or form-urlencoded payload.
 * @param {http.IncomingMessage} req
 * @returns {Promise<{ raw: string, data: any }>}
 */
function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve({ raw, data: {} });
        return;
      }
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (ct.includes('application/x-www-form-urlencoded')) {
        resolve({ raw, data: querystring.parse(raw) });
        return;
      }
      try {
        resolve({ raw, data: JSON.parse(raw) });
      } catch (e) {
        if (!ct.includes('application/json') && raw.includes('=') && !raw.trim().startsWith('{')) {
          resolve({ raw, data: querystring.parse(raw) });
          return;
        }
        const err = new Error('Invalid JSON payload');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

/**
 * Authenticate incoming Bearer token as admin or single-tenant client using constant-time comparison.
 * @param {http.IncomingMessage} req
 * @param {object} store
 * @param {string} adminPasscode
 * @returns {{ role: 'admin' } | { role: 'client', clientSlug: string } | null}
 */
function authenticateRequest(req, store, adminPasscode) {
  const authHeader = String(req.headers.authorization || '');
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = match ? match[1].trim() : '';
  if (!token) return null;
  if (safeEqualToken(token, adminPasscode)) {
    return { role: 'admin' };
  }
  for (const [slug, client] of Object.entries(store.clients || {})) {
    if (client && client.accessCode && safeEqualToken(token, String(client.accessCode))) {
      return { role: 'client', clientSlug: slug };
    }
  }
  return null;
}

/**
 * Parse RFC-4180 CSV text (handles quoted commas, newlines, escaped quotes, CRLF/LF, and BOM).
 * @param {string} csvText
 * @returns {Array<object>}
 */
function parseCsv(csvText) {
  if (typeof csvText !== 'string') return [];
  const text = csvText.replace(/^\uFEFF/, '');
  if (!text.trim()) return [];

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  const nonEmptyRows = rows.filter((r) => !(r.length === 1 && r[0].trim() === ''));
  if (nonEmptyRows.length < 2) return [];

  const headers = nonEmptyRows[0].map((h) => h.trim());
  const records = [];
  for (let rIdx = 1; rIdx < nonEmptyRows.length; rIdx++) {
    const cells = nonEmptyRows[rIdx];
    const obj = {};
    let hasValue = false;
    for (let cIdx = 0; cIdx < headers.length; cIdx++) {
      const key = headers[cIdx] || `col_${cIdx}`;
      const val = cells[cIdx] !== undefined ? cells[cIdx].trim() : '';
      if (val) hasValue = true;
      obj[key] = val;
    }
    if (hasValue) records.push(obj);
  }
  return records;
}

function normHeader(h) {
  return String(h || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normEmail(v) {
  return String(v || '').trim().toLowerCase();
}

function normPhone(v) {
  const digits = String(v || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 11 && digits.startsWith('1')) return digits.slice(1);
  return digits.length >= 7 ? digits : '';
}

function normText(v) {
  return String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function parseTags(v) {
  if (Array.isArray(v)) {
    return Array.from(new Set(v.map((t) => String(t).trim()).filter(Boolean)));
  }
  return Array.from(
    new Set(
      String(v || '')
        .split(/[,;|]/)
        .map((t) => t.trim())
        .filter(Boolean)
    )
  );
}

function parseMoney(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const cleaned = String(v || '').replace(/[^0-9.-]/g, '');
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function mapStageName(rawStage) {
  const raw = String(rawStage || '').trim();
  if (!raw) return 'New Lead';
  const low = normText(raw);
  if (low === 'new inquiry' || low === 'new lead' || low === 'lead' || low === 'new') return 'New Lead';
  if (low === 'contacted' || low === 'in discussion' || low === 'discussion' || low === 'qualified') {
    return 'In Discussion';
  }
  if (low === 'trial booked' || low === 'tour' || low === 'trial' || low === 'tour trial' || low === 'tour / trial') {
    return 'Tour / Trial';
  }
  if (low === 'showed' || low === 'booked' || low === 'appointment booked') return 'Booked';
  if (low === 'won/member' || low === 'won member' || low === 'won' || low === 'active member' || low === 'closed won') {
    return 'Active Member';
  }
  if (low === 'cold/winback' || low === 'cold winback' || low === 'nurture' || low === 'lost' || low === 'cold') {
    return 'Nurture';
  }
  const exactCanonical = CANONICAL_STAGES.find((s) => normText(s) === low);
  return exactCanonical || raw;
}

/**
 * Extract normalized PushPress Grow fields from an arbitrary row object.
 * @param {object} rawRow
 * @returns {object}
 */
function mapPushPressRow(rawRow) {
  const mapped = {};
  const setField = (field, val) => {
    if (val || mapped[field] === undefined) mapped[field] = val;
  };
  for (const [rawKey, rawVal] of Object.entries(rawRow || {})) {
    const key = normHeader(rawKey);
    const val = rawVal === null || rawVal === undefined ? '' : String(rawVal).trim();

    if (key === 'first name' || key === 'firstname' || key === 'fname') setField('firstName', val);
    else if (key === 'last name' || key === 'lastname' || key === 'lname') setField('lastName', val);
    else if (key === 'name' || key === 'full name' || key === 'contact name' || key === 'lead name' || key === 'member name') {
      setField('name', val);
    } else if (key === 'email' || key === 'email address' || key === 'e mail') setField('email', val);
    else if (key === 'phone' || key === 'phone number' || key === 'mobile' || key === 'mobile phone' || key === 'cell' || key === 'sms') {
      setField('phone', val);
    } else if (key === 'tags' || key === 'tag' || key === 'labels') setField('tags', val);
    else if (key === 'status' || key === 'member status' || key === 'lead status' || key === 'opportunity status') {
      setField('status', val);
    } else if (key === 'source' || key === 'lead source' || key === 'acquisition source' || key === 'utm source') {
      setField('source', val);
    } else if (key === 'birthday' || key === 'birth date' || key === 'dob' || key === 'date of birth') {
      setField('birthday', val);
    } else if (
      key === 'injury notes' ||
      key === 'injury health intake notes' ||
      key === 'injury intake' ||
      key === 'health notes' ||
      key === 'health intake' ||
      key === 'medical notes' ||
      key === 'notes'
    ) {
      setField('injuryNotes', val);
    } else if (key === 'membership tier' || key === 'membership' || key === 'plan' || key === 'tier') {
      setField('membershipTier', val);
    } else if (key === 'stage' || key === 'pipeline stage' || key === 'funnel stage') {
      setField('stage', val);
    } else if (key === 'value' || key === 'monetary value' || key === 'deal value' || key === 'lead value' || key === 'amount' || key === 'price') {
      setField('value', val);
    } else if (key === 'opportunity name' || key === 'opportunity' || key === 'title' || key === 'deal name') {
      setField('title', val);
    } else if (key === 'joined at' || key === 'join date' || key === 'created at' || key === 'date added') {
      setField('joinedAt', val);
    } else if (key === 'last check in' || key === 'last checkin' || key === 'last visit') {
      setField('lastCheckInAt', val);
    }
  }

  let firstName = mapped.firstName || '';
  let lastName = mapped.lastName || '';
  let fullName = mapped.name || '';
  if (!fullName && (firstName || lastName)) {
    fullName = [firstName, lastName].filter(Boolean).join(' ');
  } else if (fullName && !firstName && !lastName) {
    const parts = fullName.split(/\s+/);
    firstName = parts[0] || '';
    lastName = parts.slice(1).join(' ');
  }

  return {
    firstName,
    lastName,
    name: fullName || mapped.title || mapped.email || mapped.phone || 'Unknown Contact',
    contactName: fullName,
    email: mapped.email || '',
    phone: mapped.phone || '',
    tags: parseTags(mapped.tags),
    status: mapped.status || '',
    source: mapped.source || '',
    birthday: mapped.birthday || '',
    injuryNotes: mapped.injuryNotes || '',
    membershipTier: mapped.membershipTier || '',
    stage: mapped.stage ? mapStageName(mapped.stage) : '',
    value: parseMoney(mapped.value),
    title: mapped.title || '',
    joinedAt: mapped.joinedAt || '',
    lastCheckInAt: mapped.lastCheckInAt || '',
  };
}

/**
 * Import contacts or opportunities from PushPress Grow CSV rows with deduplication.
 * @param {object} client
 * @param {'contacts'|'opportunities'} kind
 * @param {Array<object>} rawRows
 * @returns {{ kind: string, added: number, updated: number, merged: number, total: number }}
 */
function importPushPressRecords(client, kind, rawRows) {
  const nowIso = new Date().toISOString();
  let added = 0;
  let updated = 0;

  if (kind === 'contacts') {
    if (!Array.isArray(client.contacts)) client.contacts = [];
    const byEmail = new Map();
    const byPhone = new Map();
    for (const c of client.contacts) {
      const e = normEmail(c.email);
      const p = normPhone(c.phone);
      if (e) byEmail.set(e, c);
      if (p) byPhone.set(p, c);
    }

    for (const raw of rawRows) {
      const r = mapPushPressRow(raw);
      const e = normEmail(r.email);
      const p = normPhone(r.phone);
      const existing = (e && byEmail.get(e)) || (p && byPhone.get(p)) || null;

      if (existing) {
        if (r.firstName) existing.firstName = r.firstName;
        if (r.lastName) existing.lastName = r.lastName;
        if (r.name && r.name !== 'Unknown Contact') existing.name = r.name;
        if (r.email) existing.email = r.email;
        if (r.phone) existing.phone = r.phone;
        if (r.status) existing.status = r.status;
        if (r.source) existing.source = r.source;
        if (r.birthday) existing.birthday = r.birthday;
        if (r.injuryNotes) existing.injuryNotes = r.injuryNotes;
        if (r.membershipTier) existing.membershipTier = r.membershipTier;
        if (r.joinedAt) existing.joinedAt = r.joinedAt;
        if (r.lastCheckInAt) existing.lastCheckInAt = r.lastCheckInAt;
        existing.tags = Array.from(new Set([...(existing.tags || []), ...r.tags]));
        existing.customFields = {
          ...(existing.customFields || {}),
          injuryIntake: existing.injuryNotes || '',
          birthday: existing.birthday || '',
          leadSource: existing.source || '',
          membershipTier: existing.membershipTier || '',
        };
        existing.updatedAt = nowIso;
        if (normEmail(existing.email)) byEmail.set(normEmail(existing.email), existing);
        if (normPhone(existing.phone)) byPhone.set(normPhone(existing.phone), existing);
        updated++;
      } else {
        const record = {
          id: `ct_${crypto.randomUUID().slice(0, 8)}`,
          firstName: r.firstName,
          lastName: r.lastName,
          name: r.name,
          email: r.email,
          phone: r.phone,
          tags: r.tags,
          status: r.status || 'Lead',
          source: r.source || 'PushPress Grow Import',
          birthday: r.birthday,
          injuryNotes: r.injuryNotes,
          membershipTier: r.membershipTier,
          joinedAt: r.joinedAt || nowIso.slice(0, 10),
          lastCheckInAt: r.lastCheckInAt || '',
          customFields: {
            injuryIntake: r.injuryNotes || '',
            birthday: r.birthday || '',
            leadSource: r.source || 'PushPress Grow Import',
            membershipTier: r.membershipTier || '',
          },
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        client.contacts.push(record);
        if (e) byEmail.set(e, record);
        if (p) byPhone.set(p, record);
        added++;
      }
    }
    return { kind, added, updated, merged: updated, total: client.contacts.length };
  }

  if (kind === 'opportunities') {
    if (!Array.isArray(client.opportunities)) client.opportunities = [];
    const byEmail = new Map();
    const byPhone = new Map();
    const byNameStage = new Map();

    const registerOpp = (opp) => {
      const e = normEmail(opp.email);
      const p = normPhone(opp.phone);
      const ns = `${normText(opp.contactName || opp.title)}::${normText(opp.stage)}`;
      if (e) byEmail.set(e, opp);
      if (p) byPhone.set(p, opp);
      if (normText(opp.contactName || opp.title)) byNameStage.set(ns, opp);
    };

    client.opportunities.forEach(registerOpp);

    for (const raw of rawRows) {
      const r = mapPushPressRow(raw);
      const stage = r.stage || 'New Lead';
      const contactName = r.contactName || r.title || r.name;
      const e = normEmail(r.email);
      const p = normPhone(r.phone);
      const ns = `${normText(contactName)}::${normText(stage)}`;
      const existing =
        (e && byEmail.get(e)) ||
        (p && byPhone.get(p)) ||
        (normText(contactName) && byNameStage.get(ns)) ||
        null;

      if (existing) {
        if (r.title) existing.title = r.title;
        if (contactName) existing.contactName = contactName;
        if (r.email) existing.email = r.email;
        if (r.phone) existing.phone = r.phone;
        if (r.stage) existing.stage = stage;
        if (r.value) existing.value = r.value;
        if (r.source) existing.source = r.source;
        if (r.status) existing.status = r.status;
        if (r.injuryNotes) existing.notes = r.injuryNotes;
        existing.updatedAt = nowIso;
        registerOpp(existing);
        updated++;
      } else {
        const opp = {
          id: `opp_${crypto.randomUUID().slice(0, 8)}`,
          title: r.title || `${contactName} — ${stage}`,
          contactName,
          email: r.email,
          phone: r.phone,
          stage,
          value: r.value,
          source: r.source || 'PushPress Grow Import',
          status: r.status || (stage === 'Active Member' ? 'Won' : 'Open'),
          notes: r.injuryNotes || '',
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        client.opportunities.push(opp);
        registerOpp(opp);
        added++;
      }
    }
    return { kind, added, updated, merged: updated, total: client.opportunities.length };
  }

  const err = new Error('kind must be "contacts" or "opportunities"');
  err.statusCode = 400;
  throw err;
}

/**
 * Append a message into the matching client's Unified Inbox thread (creating one if needed).
 * @param {object} client
 * @param {object} params
 * @returns {object}
 */
function appendInboxMessage(client, { threadId, channel, contactName, contactPhone, contactEmail, contactHandle, recipientId, rating, sender, subject, body, direction, deliveryMode, sid }) {
  if (!Array.isArray(client.inboxThreads)) client.inboxThreads = [];
  const nowIso = new Date().toISOString();
  const phoneKey = normPhone(contactPhone || (channel === 'SMS' ? sender : ''));
  const emailKey = normEmail(contactEmail || (channel === 'Email' ? sender : ''));

  let thread = null;
  if (threadId) {
    thread = client.inboxThreads.find((t) => t.id === threadId);
  }
  if (!thread) {
    thread = client.inboxThreads.find((t) => {
      if (t.channel !== channel) return false;
      if (phoneKey && normPhone(t.contactPhone) === phoneKey) return true;
      if (emailKey && normEmail(t.contactEmail) === emailKey) return true;
      if (recipientId && t.recipientId === recipientId) return true;
      if (contactHandle && t.contactHandle === contactHandle) return true;
      if (contactName && normText(t.contactName) === normText(contactName)) return true;
      return false;
    });
  }

  if (!thread) {
    thread = {
      id: `th_${crypto.randomUUID().slice(0, 8)}`,
      channel,
      contactName: contactName || contactPhone || contactEmail || contactHandle || recipientId || 'New Contact',
      ...(contactPhone ? { contactPhone } : {}),
      ...(contactEmail ? { contactEmail } : {}),
      ...(contactHandle ? { contactHandle } : {}),
      ...(recipientId ? { recipientId } : {}),
      ...(rating !== undefined ? { rating } : {}),
      unread: 0,
      lastMessageAt: nowIso,
      preview: '',
      messages: [],
    };
    client.inboxThreads.unshift(thread);
  }

  const msg = {
    id: `msg_${crypto.randomUUID().slice(0, 8)}`,
    direction,
    channel,
    sender,
    ...(subject ? { subject } : {}),
    ...(rating !== undefined ? { rating } : {}),
    ...(sid ? { sid } : {}),
    body,
    receivedAt: nowIso,
    deliveryMode,
  };
  thread.messages.push(msg);
  thread.lastMessageAt = nowIso;
  thread.preview = String(body || subject || '').slice(0, 120);
  if (direction === 'inbound') {
    thread.unread = (Number(thread.unread) || 0) + 1;
  }
  return { thread, msg };
}

function resolveTemplate(template, vars = {}) {
  return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) =>
    vars[key] !== undefined && vars[key] !== null ? String(vars[key]) : ''
  );
}

function extractEmailAddress(value) {
  const s = String(value || '').trim();
  const angle = s.match(/<([^<>]+)>/);
  return (angle ? angle[1] : s).replace(/[\r\n]/g, '').trim();
}

function sanitizeHeaderValue(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

function encodeMimeHeader(value) {
  const clean = sanitizeHeaderValue(value);
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function dotStuffBody(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
}

/**
 * Buffered line-oriented SMTP reply reader supporting multi-line responses.
 * @param {net.Socket|tls.TLSSocket} socket
 * @param {number} timeoutMs
 */
function createSmtpSession(socket, timeoutMs = 15000) {
  let buffer = '';
  let lines = [];
  let closed = false;
  let pendingResolve = null;
  let pendingReject = null;

  socket.setTimeout(timeoutMs);

  const failPending = (err) => {
    if (pendingReject) {
      const rj = pendingReject;
      pendingResolve = null;
      pendingReject = null;
      rj(err);
    }
  };

  const tryParseReply = () => {
    if (!pendingResolve) return;
    const collected = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      collected.push(line);
      const m = line.match(/^(\d{3})([ -])(.*)$/);
      if (m && m[2] === ' ') {
        const code = Number(m[1]);
        lines = lines.slice(i + 1);
        const rs = pendingResolve;
        pendingResolve = null;
        pendingReject = null;
        rs({ code, text: collected.join('\n'), lines: collected });
        return;
      }
    }
  };

  const onData = (chunk) => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const rawLine = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      lines.push(rawLine);
    }
    tryParseReply();
  };

  const onError = (err) => failPending(err);
  const onTimeout = () => {
    socket.destroy();
    failPending(new Error('SMTP socket timeout'));
  };
  const onClose = () => {
    closed = true;
    failPending(new Error('SMTP connection closed unexpectedly'));
  };

  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('timeout', onTimeout);
  socket.on('close', onClose);

  const readReply = (expectedCodes) =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error('SMTP socket already closed'));
        return;
      }
      pendingResolve = (reply) => {
        if (expectedCodes && !expectedCodes.includes(reply.code)) {
          reject(new Error(`SMTP unexpected reply ${reply.code}: ${reply.text}`));
          return;
        }
        resolve(reply);
      };
      pendingReject = reject;
      tryParseReply();
    });

  const command = async (cmdLine, expectedCodes) => {
    socket.write(`${cmdLine}\r\n`);
    return readReply(expectedCodes);
  };

  const detach = () => {
    socket.removeListener('data', onData);
    socket.removeListener('error', onError);
    socket.removeListener('timeout', onTimeout);
    socket.removeListener('close', onClose);
  };

  return { socket, readReply, command, detach };
}

/**
 * Connect via SMTPS (:465) or STARTTLS (:587) and complete AUTH LOGIN.
 * @param {object} cfg
 */
async function connectSmtpAndAuth(cfg = {}) {
  const host = cfg.host;
  const port = Number(cfg.port || 465);
  const user = cfg.user;
  const pass = cfg.pass;
  const ehloDomain = cfg.ehloDomain || 'rivvak.com';
  const timeoutMs = Number(cfg.timeoutMs || 15000);
  const isPlain = Boolean(cfg.plain);
  const useImplicitTls = !isPlain && (cfg.secure !== undefined ? Boolean(cfg.secure) : port === 465);

  if (!host || !user || !pass) {
    throw new Error('SMTP host, user, and pass are required');
  }

  let socket = await new Promise((resolve, reject) => {
    const onErr = (err) => reject(err);
    if (typeof cfg.connectFn === 'function') {
      const s = cfg.connectFn({ host, port }, () => {
        s.removeListener('error', onErr);
        resolve(s);
      });
      s.once('error', onErr);
      return;
    }
    if (useImplicitTls) {
      const s = tls.connect(
        {
          host,
          port,
          servername: host,
          ...(cfg.tlsOptions || {}),
        },
        () => {
          s.removeListener('error', onErr);
          resolve(s);
        }
      );
      s.once('error', onErr);
      return;
    }
    const s = net.connect({ host, port }, () => {
      s.removeListener('error', onErr);
      resolve(s);
    });
    s.once('error', onErr);
  });

  let session = createSmtpSession(socket, timeoutMs);
  try {
    const banner = await session.readReply([220]);
    let ehlo = await session.command(`EHLO ${ehloDomain}`, [250]);

    if (!isPlain && !useImplicitTls) {
      await session.command('STARTTLS', [220]);
      session.detach();
      socket = await new Promise((resolve, reject) => {
        const tlsSock = tls.connect(
          {
            socket,
            servername: host,
            ...(cfg.tlsOptions || {}),
          },
          () => resolve(tlsSock)
        );
        tlsSock.once('error', reject);
      });
      session = createSmtpSession(socket, timeoutMs);
      ehlo = await session.command(`EHLO ${ehloDomain}`, [250]);
    }

    await session.command('AUTH LOGIN', [334]);
    await session.command(Buffer.from(String(user), 'utf8').toString('base64'), [334]);
    await session.command(Buffer.from(String(pass), 'utf8').toString('base64'), [235]);

    return { session, socket, banner: banner.text, capabilities: ehlo.lines };
  } catch (err) {
    try {
      socket.destroy();
    } catch (_) {}
    throw err;
  }
}

/**
 * Verify SMTP TLS + AUTH LOGIN handshake and QUIT cleanly without sending mail.
 * @param {object} cfg
 * @returns {Promise<{ ok: boolean, authenticated: boolean, host: string, port: number, user: string, banner: string, capabilities: string[] }>}
 */
async function verifySmtpAuth(cfg = {}) {
  const { session, socket, banner, capabilities } = await connectSmtpAndAuth(cfg);
  try {
    await session.command('QUIT', [221]).catch(() => {});
    return {
      ok: true,
      authenticated: true,
      host: cfg.host,
      port: Number(cfg.port || 465),
      user: cfg.user,
      banner,
      capabilities,
    };
  } finally {
    try {
      socket.end();
    } catch (_) {}
  }
}

/**
 * Send an email via zero-dependency native TLS/STARTTLS SMTP (AUTH LOGIN).
 * @param {object} cfg
 * @returns {Promise<{ ok: boolean, messageId: string, response: string, host: string, port: number }>}
 */
async function sendSmtpEmail(cfg = {}) {
  const fromHeader = sanitizeHeaderValue(cfg.from || cfg.user);
  const toHeader = sanitizeHeaderValue(cfg.to);
  const mailFromAddr = extractEmailAddress(fromHeader || cfg.user);
  const rcptToAddr = extractEmailAddress(toHeader);
  if (!mailFromAddr || !rcptToAddr) {
    throw new Error('Valid SMTP from and to email addresses are required');
  }

  const domainPart = (mailFromAddr.split('@')[1] || 'rivvak.com').replace(/[^a-zA-Z0-9.-]/g, '');
  const messageId = `<${crypto.randomUUID()}@${domainPart}>`;
  const subjectHeader = encodeMimeHeader(cfg.subject || 'Message from Rivvak Media');
  const rawBody = cfg.text !== undefined ? cfg.text : cfg.body || '';
  const stuffedBody = dotStuffBody(rawBody);

  const headers = [
    `From: ${fromHeader}`,
    `To: ${toHeader}`,
    `Subject: ${subjectHeader}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
  ];
  if (cfg.replyTo) {
    headers.push(`Reply-To: ${sanitizeHeaderValue(cfg.replyTo)}`);
  }

  const { session, socket } = await connectSmtpAndAuth(cfg);
  try {
    await session.command(`MAIL FROM:<${mailFromAddr}>`, [250]);
    await session.command(`RCPT TO:<${rcptToAddr}>`, [250, 251]);
    await session.command('DATA', [354]);
    const mimePayload = `${headers.join('\r\n')}\r\n\r\n${stuffedBody}\r\n.`;
    const dataReply = await session.command(mimePayload, [250]);
    await session.command('QUIT', [221]).catch(() => {});
    return {
      ok: true,
      messageId,
      response: dataReply.text,
      host: cfg.host,
      port: Number(cfg.port || 465),
    };
  } finally {
    try {
      socket.end();
    } catch (_) {}
  }
}

/**
 * Shared transactional email dispatcher: Resend API -> Native TLS SMTP -> Honest dry_run_queued.
 */
async function sendTransactionalEmail({ to, subject, text, html, from, replyTo }, ctx = {}) {
  const env = ctx.env || process.env;
  const fetchImpl = ctx.fetchImpl || globalThis.fetch;
  const smtpSendImpl = ctx.smtpSendImpl || sendSmtpEmail;
  const defaultFrom = from || env.RESEND_FROM || env.SMTP_FROM || env.SMTP_USER || 'Rivvak Media <connect@rivvak.com>';

  let resendFallbackError = '';
  if (env.RESEND_API_KEY) {
    try {
      const resp = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: defaultFrom,
          to: [to],
          subject,
          text,
          ...(html ? { html } : {}),
          ...(replyTo ? { reply_to: replyTo } : {}),
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.ok) {
        return {
          ok: true,
          statusCode: 200,
          mode: 'live_resend',
          id: data.id,
          messageId: data.id,
          fromUsed: defaultFrom,
        };
      }
      resendFallbackError = data.message || `Resend HTTP ${resp.status}`;
      if (!isSmtpConfigured(env)) {
        return {
          ok: false,
          statusCode: 502,
          mode: 'resend_error',
          error: resendFallbackError,
          status: resp.status,
          fromUsed: defaultFrom,
        };
      }
    } catch (err) {
      resendFallbackError = err.message || 'Resend request failed';
      if (!isSmtpConfigured(env)) {
        return {
          ok: false,
          statusCode: 502,
          mode: 'resend_error',
          error: resendFallbackError,
          fromUsed: defaultFrom,
        };
      }
    }
  }

  if (isSmtpConfigured(env)) {
    const smtpHost = env.SMTP_HOST;
    const smtpPort = Number(env.SMTP_PORT || 465);
    const isLoopbackPlain =
      env.SMTP_PLAIN === 'true' && (smtpHost === '127.0.0.1' || smtpHost === 'localhost');
    const smtpSender = from || env.SMTP_FROM || env.RESEND_FROM || env.SMTP_USER;
    try {
      const smtpRes = await smtpSendImpl({
        host: smtpHost,
        port: smtpPort,
        user: env.SMTP_USER,
        pass: env.SMTP_PASS,
        from: smtpSender,
        to,
        subject,
        text,
        replyTo,
        plain: isLoopbackPlain,
      });
      return {
        ok: true,
        statusCode: 200,
        mode: 'live_smtp',
        messageId: smtpRes.messageId,
        response: smtpRes.response,
        fromUsed: smtpSender,
        ...(resendFallbackError ? { resendFallbackError } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        statusCode: 502,
        mode: 'smtp_error',
        error: err.message || 'SMTP delivery failed',
        fromUsed: smtpSender,
      };
    }
  }

  return {
    ok: true,
    statusCode: 200,
    mode: 'dry_run_queued',
    missingEnv: ['RESEND_API_KEY or SMTP_*'],
    fromUsed: defaultFrom,
  };
}

/**
 * Build standard and magic login portal URLs for a client slug and access code.
 * @param {string} slug
 * @param {string} [accessCode]
 * @returns {{ portalUrl: string, portalMagicUrl: string }}
 */
function buildClientPortalUrls(slug, accessCode = '') {
  const safeSlug = encodeURIComponent(String(slug || '').trim());
  const portalUrl = `https://rivvak.com/pages/client-portal?client=${safeSlug}`;
  const portalMagicUrl = accessCode
    ? `${portalUrl}&code=${encodeURIComponent(String(accessCode).trim())}`
    : portalUrl;
  return { portalUrl, portalMagicUrl };
}

/**
 * Strip any em-dashes or en-dashes so transactional onboarding copy remains clean ASCII punctuation.
 * @param {string} text
 * @returns {string}
 */
function stripFancyDashes(text) {
  return String(text || '').replace(/[\u2013\u2014]/g, ', ');
}

/**
 * Build First-Hour Welcome + Agreement + Shopify Checkout + Portal Magic Link email payload.
 * Uses official Rivvak Media contact details ONLY (connect@rivvak.com and (561) 645-0618).
 * @param {{ client: object, portalUrl: string, portalMagicUrl: string }} params
 * @returns {{ subject: string, text: string, html: string }}
 */
function buildFirstHourWelcomeEmail({ client, portalUrl, portalMagicUrl }) {
  const ob = normalizeOnboarding(client.onboarding, client);
  const greetingName = String(client.owner || client.business || 'there').trim();
  const business = String(client.business || client.slug || 'Your Business').trim();
  const invoiceUrl = ob.shopifyInvoice.invoiceUrl || portalMagicUrl;
  const setupStr = `$${ob.shopifyInvoice.setupUsd.toLocaleString('en-US')}`;
  const monthlyStr = `$${ob.shopifyInvoice.monthlyUsd.toLocaleString('en-US')}/mo`;
  const totalStr = `$${ob.shopifyInvoice.totalUsd.toLocaleString('en-US')} ${ob.shopifyInvoice.currency}`;

  const stepsBlock = ob.welcome.whatHappensNext.map((step, i) => `${i + 1}. ${step}`).join('\n');
  const checklistBlock = ob.welcome.assetChecklist.map((item) => `- ${item}`).join('\n');

  const subject = stripFancyDashes(`Welcome to Rivvak Media, ${business}: Your Project HQ & First Steps`);
  const text = stripFancyDashes(
    [
      `Hi ${greetingName},`,
      '',
      ob.welcome.headline,
      ob.welcome.introNote,
      '',
      '1) OPEN YOUR CLIENT PORTAL HQ (1 CLICK MAGIC LINK)',
      `Portal Magic Link: ${portalMagicUrl}`,
      `Direct Portal URL: ${portalUrl}`,
      '',
      '2) CLIENT AGREEMENT & SCOPE SUMMARY',
      `Agreement ID: ${ob.agreement.agreementId} (Version ${ob.agreement.version})`,
      `Scope: ${ob.agreement.scopeSummary}`,
      `Timeline: ${ob.agreement.timelineText}`,
      `Ownership: ${ob.agreement.ownershipClause}`,
      `Review and sign directly inside Project HQ: ${portalMagicUrl}`,
      '',
      '3) SHOPIFY CHECKOUT INVOICE',
      `Setup Investment: ${setupStr}`,
      `Monthly Growth OS Retainer: ${monthlyStr}`,
      `Total Due: ${totalStr}`,
      `Accepted Methods: ${ob.shopifyInvoice.paymentMethods.join(', ')}`,
      `Pay via Shopify Checkout: ${invoiceUrl}`,
      '',
      '4) WHAT HAPPENS NEXT',
      stepsBlock,
      '',
      '5) BRAND ASSET CHECKLIST (UPLOAD IN PROJECT HQ)',
      checklistBlock,
      '',
      'Need anything before our kickoff strategy call? Reach our team anytime:',
      `Email: ${OFFICIAL_SUPPORT_EMAIL}`,
      `Phone: ${OFFICIAL_SUPPORT_PHONE}`,
      '',
      'Rivvak Media',
      'https://rivvak.com/',
    ].join('\n')
  );

  const html = stripFancyDashes(
    `<div style="font-family:Arial,sans-serif;color:#111827;line-height:1.6;max-width:640px;margin:0 auto;">` +
      `<h2 style="margin:0 0 12px;">${escapeHtml(ob.welcome.headline)}</h2>` +
      `<p>Hi ${escapeHtml(greetingName)},</p>` +
      `<p>${escapeHtml(ob.welcome.introNote)}</p>` +
      `<p><a href="${escapeHtml(portalMagicUrl)}" style="display:inline-block;padding:12px 20px;background:#111827;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:bold;">Open Project HQ</a></p>` +
      `<p><strong>Agreement (${escapeHtml(ob.agreement.agreementId)}):</strong> ${escapeHtml(ob.agreement.scopeSummary)}<br/>` +
      `<strong>Timeline:</strong> ${escapeHtml(ob.agreement.timelineText)}<br/>` +
      `<strong>Ownership:</strong> ${escapeHtml(ob.agreement.ownershipClause)}</p>` +
      `<p><strong>Shopify Checkout (${escapeHtml(totalStr)}):</strong> ` +
      `Setup ${escapeHtml(setupStr)}, Monthly ${escapeHtml(monthlyStr)}<br/>` +
      `<a href="${escapeHtml(invoiceUrl)}">${escapeHtml(invoiceUrl)}</a></p>` +
      `<p><strong>What Happens Next:</strong></p>` +
      `<ol>${ob.welcome.whatHappensNext.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ol>` +
      `<p><strong>Asset Checklist:</strong></p>` +
      `<ul>${ob.welcome.assetChecklist.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul>` +
      `<hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0;"/>` +
      `<p style="font-size:13px;color:#4b5563;">Rivvak Media Support: ${escapeHtml(OFFICIAL_SUPPORT_EMAIL)} | ${escapeHtml(OFFICIAL_SUPPORT_PHONE)}</p>` +
      `</div>`
  );

  return { subject, text, html };
}

/**
 * Dispatch an onboarding email respecting dryRun or unconfigured email providers cleanly.
 * @param {{ to: string, subject: string, text: string, html?: string, replyTo?: string, dryRun?: boolean }} msg
 * @param {{ env?: object, fetchImpl?: Function, smtpSendImpl?: Function }} ctx
 * @returns {Promise<object>}
 */
async function dispatchOnboardingEmail(msg, ctx = {}) {
  const env = ctx.env || process.env;
  if (msg.dryRun === true || !isLiveEmailConfigured(env)) {
    return {
      ok: true,
      statusCode: 200,
      mode: 'dry_run',
      dryRun: true,
      to: msg.to,
      subject: msg.subject,
    };
  }
  return sendTransactionalEmail(
    {
      to: msg.to,
      subject: stripFancyDashes(msg.subject),
      text: stripFancyDashes(msg.text),
      html: msg.html ? stripFancyDashes(msg.html) : undefined,
      from: env.RESEND_FROM || env.SMTP_FROM || env.SMTP_USER || `Rivvak Media <${OFFICIAL_SUPPORT_EMAIL}>`,
      replyTo: msg.replyTo || OFFICIAL_SUPPORT_EMAIL,
    },
    ctx
  );
}

/**
 * Decode RFC-2047 encoded-word MIME headers (=?UTF-8?B?...?= and =?UTF-8?Q?...?=).
 * @param {string} value
 * @returns {string}
 */
function decodeMimeWords(value) {
  return String(value || '').replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (full, _cs, enc, text) => {
    try {
      if (enc.toUpperCase() === 'B') {
        return Buffer.from(text, 'base64').toString('utf8');
      }
      const bytes = [];
      for (let i = 0; i < text.length; i++) {
        if (text[i] === '_') {
          bytes.push(0x20);
        } else if (text[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))) {
          bytes.push(parseInt(text.slice(i + 1, i + 3), 16));
          i += 2;
        } else {
          bytes.push(text.charCodeAt(i));
        }
      }
      return Buffer.from(bytes).toString('utf8');
    } catch (_) {
      return full;
    }
  });
}

function escapeImapQuoted(value) {
  return String(value || '')
    .replace(/[\r\n]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
}

function tryConsumeImapRecord(buf) {
  let cursor = 0;
  const segments = [];
  while (cursor < buf.length) {
    const crlf = buf.indexOf('\r\n', cursor);
    const lf = crlf === -1 ? buf.indexOf('\n', cursor) : -1;
    const eol = crlf !== -1 ? crlf : lf;
    const eolLen = crlf !== -1 ? 2 : 1;
    if (eol === -1) return null;
    const linePart = buf.slice(cursor, eol).toString('utf8');
    segments.push(linePart);
    cursor = eol + eolLen;
    const litMatch = linePart.match(/\{(\d+)\+?\}$/);
    if (litMatch) {
      const litLen = Number(litMatch[1]);
      if (buf.length < cursor + litLen) return null;
      segments.push({ literal: buf.slice(cursor, cursor + litLen).toString('utf8') });
      cursor += litLen;
      continue;
    }
    return { segments, rest: buf.slice(cursor) };
  }
  return null;
}

function parseHeaderBlock(rawHeaders) {
  const unfolded = String(rawHeaders || '').replace(/\r?\n[ \t]+/g, ' ');
  const out = { date: '', from: '', subject: '' };
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = decodeMimeWords(line.slice(idx + 1).trim());
    if (key === 'date' && !out.date) out.date = val;
    else if (key === 'from' && !out.from) out.from = val;
    else if (key === 'subject' && !out.subject) out.subject = val;
  }
  return out;
}

/**
 * Connect via zero-dependency Node TLS IMAP4rev1, EXAMINE INBOX read-only, and fetch latest email headers.
 * Returns honest dry_run_unconfigured if host/user/pass are absent.
 * @param {object} cfg
 * @returns {Promise<{ ok: boolean, mode: string, folder?: string, total?: number, messages: Array<object> }>}
 */
async function fetchImapInboxSummary(cfg = {}) {
  const host = cfg.host || cfg.imapHost || '';
  const port = Number(cfg.port || cfg.imapPort || 993);
  const user = cfg.user || '';
  const pass = cfg.pass || '';
  const limit = Math.max(1, Math.min(50, Number(cfg.limit || 12) || 12));
  const timeoutMs = Math.max(500, Number(cfg.timeoutMs || 8000) || 8000);

  if (!host || !user || !pass) {
    return {
      ok: true,
      mode: 'dry_run_unconfigured',
      messages: [],
    };
  }

  const isPlain = Boolean(cfg.plain);
  let socket = null;
  let deadlineTimer = null;

  const openSocket = () =>
    new Promise((resolve, reject) => {
      const onErr = (err) => reject(err);
      if (typeof cfg.connectFn === 'function') {
        const s = cfg.connectFn({ host, port }, () => {
          s.removeListener('error', onErr);
          resolve(s);
        });
        s.once('error', onErr);
        return;
      }
      if (isPlain) {
        const s = net.connect({ host, port }, () => {
          s.removeListener('error', onErr);
          resolve(s);
        });
        s.once('error', onErr);
        return;
      }
      const s = tls.connect(
        {
          host,
          port,
          servername: host,
          ...(cfg.tlsOptions || {}),
        },
        () => {
          s.removeListener('error', onErr);
          resolve(s);
        }
      );
      s.once('error', onErr);
    });

  const runSession = async () => {
    socket = await openSocket();
    socket.setTimeout(timeoutMs);

    let buffer = Buffer.alloc(0);
    const records = [];
    let waiter = null;

    const wake = () => {
      if (waiter) {
        const fn = waiter;
        waiter = null;
        fn();
      }
    };

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      let rec;
      while ((rec = tryConsumeImapRecord(buffer)) !== null) {
        buffer = rec.rest;
        records.push(rec.segments);
      }
      wake();
    });

    let streamErr = null;
    socket.on('error', (err) => {
      streamErr = err;
      wake();
    });
    socket.on('timeout', () => {
      streamErr = new Error('IMAP socket timeout');
      try {
        socket.destroy();
      } catch (_) {}
      wake();
    });
    socket.on('close', () => {
      if (!streamErr) streamErr = new Error('IMAP connection closed');
      wake();
    });

    const nextRecord = () =>
      new Promise((resolve, reject) => {
        const check = () => {
          if (records.length > 0) {
            resolve(records.shift());
            return true;
          }
          if (streamErr) {
            reject(streamErr);
            return true;
          }
          return false;
        };
        if (check()) return;
        const poll = () => {
          if (!check()) waiter = poll;
        };
        waiter = poll;
      });

    // Wait for server greeting (* OK ...)
    const greeting = await nextRecord();
    const greetingText = greeting.filter((s) => typeof s === 'string').join(' ');
    if (/^\*\s*(NO|BAD|BYE)/i.test(greetingText)) {
      throw new Error(`IMAP server rejected connection: ${greetingText}`);
    }

    let tagSeq = 0;
    const sendCmd = async (cmdLine) => {
      const tag = `A${String(++tagSeq).padStart(3, '0')}`;
      socket.write(`${tag} ${cmdLine}\r\n`);
      const collected = [];
      while (true) {
        const rec = await nextRecord();
        const textJoin = rec.filter((s) => typeof s === 'string').join(' ').trim();
        if (textJoin.startsWith(`${tag} `)) {
          const statusMatch = textJoin.match(new RegExp(`^${tag}\\s+(OK|NO|BAD)\\b(.*)$`, 'i'));
          if (statusMatch) {
            const status = statusMatch[1].toUpperCase();
            if (status !== 'OK') {
              throw new Error(`IMAP command failed (${tag}): ${textJoin}`);
            }
            return { tag, status, line: textJoin, untagged: collected };
          }
        }
        collected.push(rec);
      }
    };

    await sendCmd(`LOGIN "${escapeImapQuoted(user)}" "${escapeImapQuoted(pass)}"`);
    const examine = await sendCmd('EXAMINE INBOX');
    let total = 0;
    for (const rec of examine.untagged) {
      const line = rec.filter((s) => typeof s === 'string').join(' ');
      const existsMatch = line.match(/^\*\s+(\d+)\s+EXISTS\b/i);
      if (existsMatch) total = Number(existsMatch[1]);
    }

    if (total <= 0) {
      await sendCmd('LOGOUT').catch(() => {});
      return { ok: true, mode: 'live_imap', folder: 'INBOX', total: 0, messages: [] };
    }

    const startSeq = Math.max(1, total - limit + 1);
    const fetchRes = await sendCmd(
      `FETCH ${startSeq}:${total} (UID FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (DATE FROM SUBJECT)])`
    );

    const messages = [];
    for (const rec of fetchRes.untagged) {
      const fullText = rec.filter((s) => typeof s === 'string').join(' ');
      const seqMatch = fullText.match(/^\*\s+(\d+)\s+FETCH\b/i);
      if (!seqMatch) continue;
      const uidMatch = fullText.match(/\bUID\s+(\d+)\b/i);
      const flagsMatch = fullText.match(/\bFLAGS\s*\(([^)]*)\)/i);
      const internalDateMatch = fullText.match(/\bINTERNALDATE\s+"([^"]+)"/i);
      const literalSeg = rec.find((s) => s && typeof s === 'object' && typeof s.literal === 'string');
      const headers = parseHeaderBlock(literalSeg ? literalSeg.literal : '');
      messages.push({
        uid: uidMatch ? Number(uidMatch[1]) : Number(seqMatch[1]),
        date: headers.date || (internalDateMatch ? internalDateMatch[1] : ''),
        from: headers.from,
        subject: headers.subject || '(No Subject)',
        seen: flagsMatch ? /\\Seen/i.test(flagsMatch[1]) : false,
      });
    }

    messages.sort((a, b) => b.uid - a.uid);
    await sendCmd('LOGOUT').catch(() => {});

    return {
      ok: true,
      mode: 'live_imap',
      folder: 'INBOX',
      total,
      messages: messages.slice(0, limit),
    };
  };

  try {
    const deadlinePromise = new Promise((_, reject) => {
      deadlineTimer = setTimeout(() => {
        if (socket) {
          try {
            socket.destroy();
          } catch (_) {}
        }
        reject(new Error(`IMAP summary timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof deadlineTimer.unref === 'function') deadlineTimer.unref();
    });
    return await Promise.race([runSession(), deadlinePromise]);
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    if (socket) {
      try {
        socket.end();
      } catch (_) {}
    }
  }
}

/**
 * Verify Stripe-Signature header (t=...,v1=...) using HMAC-SHA256 & crypto.timingSafeEqual.
 * @param {string} rawBody
 * @param {string} signatureHeader
 * @param {string} secret
 * @param {number} toleranceSec
 * @returns {{ valid: boolean, timestamp?: number, reason?: string }}
 */
function verifyStripeSignature(rawBody, signatureHeader, secret, toleranceSec = 300) {
  if (!secret || typeof secret !== 'string') {
    return { valid: false, reason: 'Missing webhook secret' };
  }
  const header = String(signatureHeader || '').trim();
  if (!header) {
    return { valid: false, reason: 'Missing Stripe-Signature header' };
  }
  let timestamp = '';
  const signatures = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === 't') timestamp = v;
    else if (k === 'v1' && v) signatures.push(v);
  }
  const tNum = Number(timestamp);
  if (!timestamp || !Number.isFinite(tNum) || tNum <= 0 || signatures.length === 0) {
    return { valid: false, reason: 'Malformed Stripe-Signature header' };
  }
  if (toleranceSec > 0) {
    const nowSec = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - tNum) > toleranceSec) {
      return { valid: false, reason: 'Stripe-Signature timestamp outside tolerance' };
    }
  }
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${String(rawBody || '')}`, 'utf8')
    .digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  for (const sig of signatures) {
    if (!/^[0-9a-f]+$/i.test(sig)) continue;
    const sigBuf = Buffer.from(sig, 'hex');
    if (sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(expectedBuf, sigBuf)) {
      return { valid: true, timestamp: tNum };
    }
  }
  return { valid: false, reason: 'Signature mismatch' };
}

/**
 * Dispatch an outbound channel message or workflow webhook honestly.
 * Never fabricates live carrier delivery when env vars are missing.
 */
async function dispatchChannelMessage(client, store, channel, payload, ctx) {
  const { env, fetchImpl } = ctx;
  const nowIso = new Date().toISOString();
  if (!Array.isArray(client.outboundQueue)) client.outboundQueue = [];
  if (!Array.isArray(client.executionLogs)) client.executionLogs = [];

  const targetWebhook = payload.webhookUrl || client.webhookUrl || store.settings.globalWebhookUrl || env.WEBHOOK_URL || '';
  let webhookResult = null;
  if (targetWebhook && payload.forwardWebhook !== false) {
    try {
      const whRes = await fetchImpl(targetWebhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event: `outbound_${channel.toLowerCase().replace(/\s+/g, '_')}`,
          clientSlug: client.slug,
          business: client.business,
          channel,
          payload,
          timestamp: nowIso,
        }),
      });
      webhookResult = { attempted: true, ok: whRes.ok, status: whRes.status, url: targetWebhook };
    } catch (err) {
      webhookResult = { attempted: true, ok: false, error: err.message, url: targetWebhook };
    }
  }

  if (channel === 'SMS') {
    const required = ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'];
    const missingEnv = required.filter((k) => !env[k]);
    if (missingEnv.length === 0) {
      const sid = env.TWILIO_ACCOUNT_SID;
      const auth = Buffer.from(`${sid}:${env.TWILIO_AUTH_TOKEN}`).toString('base64');
      const form = new URLSearchParams({
        To: payload.to,
        From: client.twilioNumber || env.TWILIO_FROM_NUMBER,
        Body: payload.body,
      });
      const resp = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        return {
          statusCode: 502,
          result: { ok: false, mode: 'twilio_error', status: resp.status, error: data.message || 'Twilio API error' },
        };
      }
      const { thread, msg } = appendInboxMessage(client, {
        threadId: payload.threadId,
        channel: 'SMS',
        contactName: payload.contactName || payload.to,
        contactPhone: payload.to,
        sender: client.business,
        body: payload.body,
        direction: 'outbound',
        deliveryMode: 'live_twilio',
        sid: data.sid,
      });
      return {
        statusCode: 200,
        result: { ok: true, mode: 'live_twilio', sid: data.sid, status: data.status, threadId: thread.id, messageId: msg.id, webhookResult },
      };
    }

    const { thread, msg } = appendInboxMessage(client, {
      threadId: payload.threadId,
      channel: 'SMS',
      contactName: payload.contactName || payload.to,
      contactPhone: payload.to,
      sender: client.business,
      body: payload.body,
      direction: 'outbound',
      deliveryMode: 'dry_run_queued',
    });
    const queueEntry = {
      id: `oq_${crypto.randomUUID().slice(0, 8)}`,
      channel: 'SMS',
      to: payload.to,
      body: payload.body,
      mode: 'dry_run_queued',
      missingEnv,
      webhookResult,
      createdAt: nowIso,
    };
    client.outboundQueue.push(queueEntry);
    return {
      statusCode: 200,
      result: { ok: true, mode: 'dry_run_queued', missingEnv, queueId: queueEntry.id, threadId: thread.id, messageId: msg.id, webhookResult },
    };
  }

  if (channel === 'Email') {
    const fromFallback = env.RESEND_FROM || env.SMTP_FROM || env.SMTP_USER || store.settings.agencyEmail || 'Rivvak Media <connect@rivvak.com>';
    const emailOut = await sendTransactionalEmail(
      {
        to: payload.to,
        subject: payload.subject || `Message from ${client.business}`,
        text: payload.body,
        html: payload.html,
        from: fromFallback,
        replyTo: payload.replyTo,
      },
      ctx
    );

    if (!emailOut.ok) {
      return {
        statusCode: emailOut.statusCode || 502,
        result: {
          ok: false,
          mode: emailOut.mode,
          ...(emailOut.status ? { status: emailOut.status } : {}),
          error: emailOut.error,
        },
      };
    }

    if (emailOut.mode === 'live_resend') {
      const { thread, msg } = appendInboxMessage(client, {
        threadId: payload.threadId,
        channel: 'Email',
        contactName: payload.contactName || payload.to,
        contactEmail: payload.to,
        sender: emailOut.fromUsed,
        subject: payload.subject,
        body: payload.body,
        direction: 'outbound',
        deliveryMode: 'live_resend',
        sid: emailOut.id,
      });
      return {
        statusCode: 200,
        result: { ok: true, mode: 'live_resend', id: emailOut.id, threadId: thread.id, messageId: msg.id, webhookResult },
      };
    }

    if (emailOut.mode === 'live_smtp') {
      const { thread, msg } = appendInboxMessage(client, {
        threadId: payload.threadId,
        channel: 'Email',
        contactName: payload.contactName || payload.to,
        contactEmail: payload.to,
        sender: emailOut.fromUsed,
        subject: payload.subject,
        body: payload.body,
        direction: 'outbound',
        deliveryMode: 'live_smtp',
        sid: emailOut.messageId,
      });
      return {
        statusCode: 200,
        result: {
          ok: true,
          mode: 'live_smtp',
          messageId: emailOut.messageId,
          inboxMessageId: msg.id,
          threadId: thread.id,
          response: emailOut.response,
          webhookResult,
        },
      };
    }

    const missingEnv = emailOut.missingEnv || ['RESEND_API_KEY or SMTP_*'];
    const { thread, msg } = appendInboxMessage(client, {
      threadId: payload.threadId,
      channel: 'Email',
      contactName: payload.contactName || payload.to,
      contactEmail: payload.to,
      sender: client.email || store.settings.agencyEmail,
      subject: payload.subject,
      body: payload.body,
      direction: 'outbound',
      deliveryMode: 'dry_run_queued',
    });
    const queueEntry = {
      id: `oq_${crypto.randomUUID().slice(0, 8)}`,
      channel: 'Email',
      to: payload.to,
      subject: payload.subject || '',
      body: payload.body,
      mode: 'dry_run_queued',
      missingEnv,
      webhookResult,
      createdAt: nowIso,
    };
    client.outboundQueue.push(queueEntry);
    return {
      statusCode: 200,
      result: { ok: true, mode: 'dry_run_queued', missingEnv, queueId: queueEntry.id, threadId: thread.id, messageId: msg.id, webhookResult },
    };
  }

  if (channel === 'Instagram DM') {
    const required = ['META_ACCESS_TOKEN', 'META_IG_USER_ID'];
    const missingEnv = required.filter((k) => !env[k]);
    const igUserId = client.igUserId || env.META_IG_USER_ID;
    if (missingEnv.length === 0) {
      const resp = await fetchImpl(`https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.META_ACCESS_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          recipient: { id: payload.recipientId },
          message: { text: payload.body },
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        return {
          statusCode: 502,
          result: { ok: false, mode: 'meta_error', status: resp.status, error: data.error?.message || 'Meta Graph API error' },
        };
      }
      const { thread, msg } = appendInboxMessage(client, {
        threadId: payload.threadId,
        channel: 'Instagram DM',
        contactName: payload.contactName || payload.recipientId,
        recipientId: payload.recipientId,
        sender: client.business,
        body: payload.body,
        direction: 'outbound',
        deliveryMode: 'live_meta',
        sid: data.message_id,
      });
      return {
        statusCode: 200,
        result: { ok: true, mode: 'live_meta', messageId: data.message_id, threadId: thread.id, inboxMessageId: msg.id, webhookResult },
      };
    }

    const { thread, msg } = appendInboxMessage(client, {
      threadId: payload.threadId,
      channel: 'Instagram DM',
      contactName: payload.contactName || payload.recipientId,
      recipientId: payload.recipientId,
      sender: client.business,
      body: payload.body,
      direction: 'outbound',
      deliveryMode: 'dry_run_queued',
    });
    const queueEntry = {
      id: `oq_${crypto.randomUUID().slice(0, 8)}`,
      channel: 'Instagram DM',
      to: payload.recipientId,
      body: payload.body,
      mode: 'dry_run_queued',
      missingEnv,
      webhookResult,
      createdAt: nowIso,
    };
    client.outboundQueue.push(queueEntry);
    return {
      statusCode: 200,
      result: { ok: true, mode: 'dry_run_queued', missingEnv, queueId: queueEntry.id, threadId: thread.id, messageId: msg.id, webhookResult },
    };
  }

  return {
    statusCode: 400,
    result: { ok: false, error: `Unsupported channel: ${channel}` },
  };
}

/**
 * Trigger a specific workflow on a client cleanly (live or dry_run_queued + webhook forward).
 */
async function executeWorkflow(client, store, { workflow, contact, payload, webhookUrl }, ctx) {
  const nowIso = new Date().toISOString();
  if (!Array.isArray(client.executionLogs)) client.executionLogs = [];

  const firstName =
    contact?.firstName ||
    (contact?.name ? String(contact.name).split(/\s+/)[0] : '') ||
    (payload?.leadName ? String(payload.leadName).split(/\s+/)[0] : '') ||
    'there';

  const renderedMessage = resolveTemplate(workflow?.template || payload?.message || '', {
    firstName,
    name: contact?.name || payload?.leadName || firstName,
    business: client.business,
    owner: client.owner,
    sessionType: payload?.sessionType || 'training session',
    scheduledAt: payload?.scheduledAt || '',
  });

  const channel = workflow?.channel || payload?.channel || 'SMS';
  const to =
    channel === 'Email'
      ? contact?.email || payload?.email || ''
      : channel === 'Instagram DM'
      ? contact?.recipientId || payload?.recipientId || ''
      : contact?.phone || payload?.phone || payload?.to || '';

  const targetWebhook = webhookUrl || client.webhookUrl || store.settings.globalWebhookUrl || ctx.env.WEBHOOK_URL || '';
  let dispatchOutcome;

  if (to) {
    const dispatched = await dispatchChannelMessage(
      client,
      store,
      channel,
      {
        to,
        recipientId: to,
        contactName: contact?.name || payload?.leadName || to,
        subject: payload?.subject || workflow?.name || client.business,
        body: renderedMessage,
        webhookUrl: targetWebhook,
      },
      ctx
    );
    dispatchOutcome = dispatched.result;
  } else {
    const hasEmailProvider = Boolean(
      ctx.env.RESEND_API_KEY || (ctx.env.SMTP_HOST && ctx.env.SMTP_USER && ctx.env.SMTP_PASS)
    );
    const missingEnv =
      channel === 'Email'
        ? hasEmailProvider
          ? []
          : ['RESEND_API_KEY or SMTP_*']
        : ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'].filter((k) => !ctx.env[k]);
    let webhookResult = null;
    if (targetWebhook) {
      try {
        const whRes = await ctx.fetchImpl(targetWebhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            event: 'workflow_trigger',
            clientSlug: client.slug,
            workflowId: workflow?.id || 'custom',
            workflowName: workflow?.name || 'Custom Workflow',
            message: renderedMessage,
            payload,
            timestamp: nowIso,
          }),
        });
        webhookResult = { attempted: true, ok: whRes.ok, status: whRes.status, url: targetWebhook };
      } catch (err) {
        webhookResult = { attempted: true, ok: false, error: err.message, url: targetWebhook };
      }
    }
    dispatchOutcome = {
      ok: true,
      mode: missingEnv.length === 0 ? 'queued_no_recipient' : 'dry_run_queued',
      missingEnv,
      webhookResult,
    };
  }

  if (workflow) {
    workflow.runCount = (Number(workflow.runCount) || 0) + 1;
    workflow.lastRunAt = nowIso;
  }

  const logEntry = {
    id: `log_${crypto.randomUUID().slice(0, 8)}`,
    workflowId: workflow?.id || 'custom',
    workflowName: workflow?.name || 'Custom Workflow',
    channel,
    to: to || '(workflow log only)',
    message: renderedMessage,
    mode: dispatchOutcome.mode,
    missingEnv: dispatchOutcome.missingEnv || [],
    webhookResult: dispatchOutcome.webhookResult || null,
    ranAt: nowIso,
  };
  client.executionLogs.push(logEntry);
  return logEntry;
}

function extractBirthdayMmDd(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[2]}-${iso[3]}`;
  const slash = s.match(/^(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?$/);
  if (slash) return `${slash[1].padStart(2, '0')}-${slash[2].padStart(2, '0')}`;
  const mmdd = s.match(/^(\d{2})-(\d{2})$/);
  if (mmdd) return `${mmdd[1]}-${mmdd[2]}`;
  return '';
}

function toDayStartMs(dateInput) {
  const d = new Date(dateInput);
  if (Number.isNaN(d.getTime())) return NaN;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/**
 * Execute one idempotent 24/7 scheduler tick across one or all clients.
 * Checks: 24h/2h booking reminders, MM-DD birthdays, 7/14/30d retention check-ins, due social posts.
 * @param {string|object|null} clientSlugOrOpts
 * @param {object} [maybeOpts]
 * @returns {Promise<{ ok: boolean, ranAt: string, processedCount: number, results: Array<object> }>}
 */
async function runSchedulerTick(clientSlugOrOpts = null, maybeOpts = {}) {
  let clientSlug = null;
  let options = maybeOpts;
  if (clientSlugOrOpts && typeof clientSlugOrOpts === 'object') {
    options = clientSlugOrOpts;
  } else if (typeof clientSlugOrOpts === 'string') {
    clientSlug = clientSlugOrOpts;
  }

  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const storePath = resolveStorePath(options);
  const store = options.store || (await loadStore(storePath, env));
  const now = options.now ? new Date(options.now) : new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  let todayYYYYMMDD;
  let todayMMDD;
  if (typeof options.now === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(options.now)) {
    todayYYYYMMDD = options.now;
    todayMMDD = options.now.slice(5, 10);
  } else {
    const yyyy = String(now.getFullYear());
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    todayYYYYMMDD = `${yyyy}-${mm}-${dd}`;
    todayMMDD = `${mm}-${dd}`;
  }

  const targets = clientSlug
    ? store.clients[clientSlug]
      ? [store.clients[clientSlug]]
      : []
    : Object.values(store.clients || {});

  const results = [];
  let dirty = false;

  for (const client of targets) {
    if (!client.processedScheduleKeys || typeof client.processedScheduleKeys !== 'object') {
      client.processedScheduleKeys = {};
    }
    const workflows = Array.isArray(client.workflows) ? client.workflows : [];
    const findEnabledWorkflow = (triggerName, namePattern) =>
      workflows.find(
        (w) =>
          w &&
          w.active !== false &&
          (w.trigger === triggerName || (namePattern && namePattern.test(String(w.name || ''))))
      );

    // 1. 24h & 2h Booking Reminders
    const bookingWf = findEnabledWorkflow('booking_reminder', /reminder/i);
    if (bookingWf && Array.isArray(client.bookings)) {
      for (const bk of client.bookings) {
        if (!['Confirmed', 'Tour Scheduled', 'Pending'].includes(bk.status)) continue;
        const bkMs = Date.parse(bk.scheduledAt || bk.dateTime || '');
        if (!Number.isFinite(bkMs)) continue;
        const hoursUntil = (bkMs - nowMs) / 3600000;
        let windowTag = null;
        if (hoursUntil > 0 && hoursUntil <= 2.5) windowTag = '2h';
        else if (hoursUntil > 2.5 && hoursUntil <= 24.5) windowTag = '24h';
        if (!windowTag) continue;

        const key = `booking:${bk.id}:${windowTag}`;
        if (client.processedScheduleKeys[key]) continue;

        const log = await executeWorkflow(
          client,
          store,
          {
            workflow: bookingWf,
            contact: { name: bk.leadName, phone: bk.phone, email: bk.email },
            payload: {
              leadName: bk.leadName,
              phone: bk.phone,
              email: bk.email,
              sessionType: bk.sessionType,
              scheduledAt: bk.scheduledAt,
              window: windowTag,
            },
          },
          { env, fetchImpl }
        );
        client.processedScheduleKeys[key] = nowIso;
        dirty = true;
        results.push({ clientSlug: client.slug, category: `booking_reminder_${windowTag}`, key, log });
      }
    }

    // 2. Member Birthdays (MM-DD)
    const birthdayWf = findEnabledWorkflow('member_birthday', /birthday/i);
    if (birthdayWf && Array.isArray(client.contacts)) {
      for (const c of client.contacts) {
        const bday = extractBirthdayMmDd(c.birthday || c.customFields?.birthday);
        if (!bday || bday !== todayMMDD) continue;
        const key = `birthday:${c.id}:${todayYYYYMMDD}`;
        if (client.processedScheduleKeys[key]) continue;

        const log = await executeWorkflow(
          client,
          store,
          { workflow: birthdayWf, contact: c, payload: { birthday: bday } },
          { env, fetchImpl }
        );
        client.processedScheduleKeys[key] = nowIso;
        dirty = true;
        results.push({ clientSlug: client.slug, category: 'member_birthday', key, log });
      }
    }

    // 3. 7 / 14 / 30-Day Retention Check-Ins
    const retentionWf = findEnabledWorkflow('retention_checkin', /retention/i);
    if (retentionWf && Array.isArray(client.contacts)) {
      const todayDayMs = toDayStartMs(todayYYYYMMDD);
      for (const c of client.contacts) {
        const refDate = c.lastCheckInAt || c.joinedAt || '';
        const refDayMs = toDayStartMs(refDate);
        if (!Number.isFinite(refDayMs) || !Number.isFinite(todayDayMs)) continue;
        const daysSince = Math.floor((todayDayMs - refDayMs) / 86400000);
        if (![7, 14, 30].includes(daysSince)) continue;

        const key = `retention:${c.id}:${daysSince}d:${String(refDate).slice(0, 10)}`;
        if (client.processedScheduleKeys[key]) continue;

        const log = await executeWorkflow(
          client,
          store,
          { workflow: retentionWf, contact: c, payload: { milestoneDays: daysSince } },
          { env, fetchImpl }
        );
        client.processedScheduleKeys[key] = nowIso;
        dirty = true;
        results.push({ clientSlug: client.slug, category: `retention_${daysSince}d`, key, log });
      }
    }

    // 4. Due Scheduled Social Posts (scheduledAt <= now)
    const posts = client.marketing?.scheduledPosts;
    if (Array.isArray(posts)) {
      for (const post of posts) {
        if (!['Scheduled', 'Queued'].includes(post.status)) continue;
        const postMs = Date.parse(post.scheduledAt || '');
        if (!Number.isFinite(postMs) || postMs > nowMs) continue;
        const key = `post:${post.id}`;
        if (client.processedScheduleKeys[key]) continue;

        const targetWebhook = client.webhookUrl || store.settings.globalWebhookUrl || env.WEBHOOK_URL || '';
        let webhookResult = null;
        if (targetWebhook) {
          try {
            const whRes = await fetchImpl(targetWebhook, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                event: 'scheduled_social_post_due',
                clientSlug: client.slug,
                post,
                timestamp: nowIso,
              }),
            });
            webhookResult = { attempted: true, ok: whRes.ok, status: whRes.status, url: targetWebhook };
          } catch (err) {
            webhookResult = { attempted: true, ok: false, error: err.message, url: targetWebhook };
          }
        }

        const missingEnv = ['META_ACCESS_TOKEN', 'META_IG_USER_ID'].filter((k) => !env[k]);
        post.status = webhookResult?.ok ? 'Dispatched (Webhook)' : 'Queued (Dry-Run)';
        post.dispatchedAt = nowIso;

        if (!Array.isArray(client.executionLogs)) client.executionLogs = [];
        const log = {
          id: `log_${crypto.randomUUID().slice(0, 8)}`,
          workflowId: 'social_scheduler',
          workflowName: `Social Post Due: ${post.platform} — ${post.title}`,
          channel: post.platform,
          to: post.platform,
          message: post.caption || post.title,
          mode: webhookResult?.ok ? 'webhook_dispatched' : 'dry_run_queued',
          missingEnv,
          webhookResult,
          ranAt: nowIso,
        };
        client.executionLogs.push(log);
        client.processedScheduleKeys[key] = nowIso;
        dirty = true;
        results.push({ clientSlug: client.slug, category: 'scheduled_post', key, log });
      }
    }

    // 5. 3-Day-Ahead Retainer / Renewal Reminders
    const renewalDateRaw =
      client.retainerDueAt ||
      client.renewalDate ||
      client.billing?.nextBillingAt ||
      client.billing?.renewalAt ||
      client.billing?.currentPeriodEnd ||
      '';
    if (renewalDateRaw && client.billing?.status !== 'canceled') {
      const dueDayMs = toDayStartMs(renewalDateRaw);
      const todayDayMs = toDayStartMs(todayYYYYMMDD);
      if (Number.isFinite(dueDayMs) && Number.isFinite(todayDayMs)) {
        const daysUntil = Math.round((dueDayMs - todayDayMs) / 86400000);
        if (daysUntil >= 0 && daysUntil <= 3) {
          const dueKeyDate = String(renewalDateRaw).slice(0, 10);
          const key = `retainer_renewal:${client.slug}:${dueKeyDate}`;
          if (!client.processedScheduleKeys[key]) {
            const reminderChannel = client.email ? 'Email' : client.phone ? 'SMS' : 'Email';
            const retainerAmount = client.retainerAmount || client.billing?.retainerAmount || '';
            const reminderText = `Heads up ${client.owner || client.business}: your Rivvak Media monthly growth retainer${
              retainerAmount ? ` (${retainerAmount})` : ''
            } renews in ${daysUntil} day${daysUntil === 1 ? '' : 's'} (${dueKeyDate}). Reply anytime with questions or campaign updates.`;
            const log = await executeWorkflow(
              client,
              store,
              {
                workflow: {
                  id: 'wf_retainer_renewal_3d',
                  name: '3-Day-Ahead Retainer / Renewal Reminder',
                  channel: reminderChannel,
                  template: reminderText,
                },
                contact: {
                  name: client.owner || client.business,
                  email: client.email || '',
                  phone: client.phone || '',
                },
                payload: {
                  channel: reminderChannel,
                  subject: `Rivvak Media Retainer Renewal Reminder (${dueKeyDate})`,
                  message: reminderText,
                  dueDate: dueKeyDate,
                  daysUntil,
                },
              },
              { env, fetchImpl, smtpSendImpl: options.smtpSendImpl }
            );
            client.processedScheduleKeys[key] = nowIso;
            dirty = true;
            results.push({ clientSlug: client.slug, category: 'retainer_renewal_3d', key, log });
          }
        }
      }
    }
  }

  if (dirty && !options.store) {
    await saveStore(storePath, store, env);
  }

  return {
    ok: true,
    ranAt: nowIso,
    processedCount: results.length,
    results,
  };
}

/**
 * Resolve which client owns an inbound webhook event.
 * @param {object} store
 * @param {object} hints
 * @returns {object|null}
 */
function matchInboundClient(store, { slug, toPhone, igUserId, locationName }) {
  const clients = Object.values(store.clients || {});
  if (slug && store.clients[slug]) return store.clients[slug];

  const targetPhone = normPhone(toPhone);
  if (targetPhone) {
    const byNum = clients.find(
      (c) => normPhone(c.twilioNumber) === targetPhone || normPhone(c.phone) === targetPhone
    );
    if (byNum) return byNum;
  }

  if (igUserId) {
    const byIg = clients.find((c) => c.igUserId && String(c.igUserId) === String(igUserId));
    if (byIg) return byIg;
  }

  if (locationName) {
    const low = normText(locationName);
    const byLoc = clients.find((c) => low.includes(normText(c.business)) || low.includes(normText(c.owner)));
    if (byLoc) return byLoc;
  }

  return store.clients['clean-results'] || clients[0] || null;
}

/**
 * Create the zero-dependency HTTP server without immediately binding a port.
 * @param {object} options
 * @returns {http.Server}
 */
function createServer(options = {}) {
  if (options.loadEnv !== false && !options.env) {
    loadDotEnv(options.envPath);
  }
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const smtpSendImpl = options.smtpSendImpl || sendSmtpEmail;
  const storePath = resolveStorePath(options);
  const adminPasscode = options.adminPasscode || env.ADMIN_PASSCODE || 'Jh22mp21??.';
  const metaVerifyToken = options.metaVerifyToken || env.META_VERIFY_TOKEN || 'rivvak-meta-verify-2026';
  const serverStartedAtMs = Date.now();
  const leadRateWindowMs = Number(options.leadRateWindowMs || LEAD_RATE_WINDOW_MS);
  const leadRateMax = Number(options.leadRateMaxRequests || LEAD_RATE_MAX_REQUESTS);
  const leadRateLimiter = new Map();
  const trackRateWindowMs = Number(options.trackRateWindowMs || TRACK_RATE_WINDOW_MS);
  const trackRateMax = Number(options.trackRateMaxRequests || TRACK_RATE_MAX_REQUESTS);
  const trackRateLimiter = new Map();
  const analyticsCache = new Map();

  const getClientIp = (req) => {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      return xff.split(',')[0].trim();
    }
    return req.socket?.remoteAddress || 'unknown';
  };

  const checkSlidingRateLimit = (limiter, ip, windowMs, max) => {
    const nowMs = Date.now();
    const prev = limiter.get(ip) || [];
    const recent = prev.filter((ts) => nowMs - ts < windowMs);
    if (recent.length >= max) {
      limiter.set(ip, recent);
      const retryAfterSec = Math.max(1, Math.ceil((recent[0] + windowMs - nowMs) / 1000));
      return { allowed: false, retryAfterSec };
    }
    recent.push(nowMs);
    limiter.set(ip, recent);
    if (limiter.size > 2000) {
      for (const [k, list] of limiter.entries()) {
        if (!list.some((ts) => nowMs - ts < windowMs)) {
          limiter.delete(k);
        }
      }
    }
    return { allowed: true };
  };

  const checkLeadRateLimit = (ip) => checkSlidingRateLimit(leadRateLimiter, ip, leadRateWindowMs, leadRateMax);
  const checkTrackRateLimit = (ip) => checkSlidingRateLimit(trackRateLimiter, ip, trackRateWindowMs, trackRateMax);

  // Ensure store file exists at server creation
  const initialLoad = loadStore(storePath, env);
  if (initialLoad && typeof initialLoad.catch === 'function') {
    initialLoad.catch((err) => {
      console.error(`[rivvak-automation-backend] Initial store load warning: ${err.message}`);
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      applySecurityHeaders(res);
      const corsRejected = applyCors(req, res, env);
      if (req.method === 'OPTIONS') {
        if (corsRejected) {
          sendJson(res, 403, { error: 'Origin not allowed' });
        } else {
          res.writeHead(204);
          res.end();
        }
        return;
      }

      const parsedUrl = new url.URL(req.url || '/', 'http://127.0.0.1');
      const pathname = (parsedUrl.pathname || '/').replace(/\/+$/, '') || '/';
      const queryParams = Object.fromEntries(parsedUrl.searchParams.entries());
      const method = (req.method || 'GET').toUpperCase();
      const store = await loadStore(storePath, env);

      // --- Public Routes ---
      if (method === 'GET' && pathname === '/') {
        const uptimeSeconds = Math.max(0, Math.floor((Date.now() - serverStartedAtMs) / 1000));
        const clientsCount = Object.keys(store.clients || {}).length;
        const publicLeadsCount = Array.isArray(store.publicLeads) ? store.publicLeads.length : 0;
        const smtpConfigured = isSmtpConfigured(env);
        const acceptHeader = String(req.headers.accept || '').toLowerCase();
        if (acceptHeader.includes('text/html') && queryParams.format !== 'json') {
          sendHtml(
            res,
            200,
            renderStatusDashboardHtml({
              uptimeSeconds,
              clientsCount,
              publicLeadsCount,
              smtpConfigured,
            })
          );
          return;
        }
        sendJson(res, 200, {
          ok: true,
          service: SERVICE_NAME,
          brand: BRAND_NAME,
          version: SERVICE_VERSION,
          status: 'online',
          uptimeSeconds,
          clients: clientsCount,
          publicLeadsCount,
          smtpConfigured,
          endpoints: {
            health: '/api/health',
            publicLead: '/api/public/lead',
            publicTrack: '/api/public/track',
            adminVerifyPasscode: '/api/admin/verify-passcode',
            state: '/api/state',
            adminClients: '/api/admin/clients',
            adminLeads: '/api/admin/leads',
            adminEmailInbox: '/api/admin/email-inbox',
            adminIntegrations: '/api/admin/integrations',
            adminAnalyticsOverview: '/api/admin/analytics-overview',
            adminBackup: '/api/admin/backup',
            adminRestore: '/api/admin/restore',
            stripeWebhook: '/webhooks/stripe',
            vapiWebhook: '/webhooks/vapi',
            opsDashboard: '/ops',
            adminOpsDashboard: '/api/admin/ops/dashboard',
            adminVapiCalls: '/api/admin/vapi/calls',
            adminCommunications: '/api/admin/communications',
            adminJobs: '/api/admin/jobs',
            adminReviews: '/api/admin/reviews/run',
            adminPcStatus: '/api/admin/pc-status',
            adminGooglePerformance: '/api/admin/google-performance',
            adminApprovals: '/api/admin/approvals',
            overlay: '/overlay.js',
          },
          timestamp: new Date().toISOString(),
        });
        return;
      }

      if (method === 'GET' && pathname === '/ops') {
        sendHtml(res, 200, opsUi.renderOpsDashboardHtml());
        return;
      }

      if (method === 'GET' && (pathname === '/overlay.js' || pathname === '/api/client/carleen-ligozio/overlay.js')) {
        const scriptCandidate = path.join(__dirname, 'carleen-overlay.js');
        if (fs.existsSync(scriptCandidate)) {
          const content = fs.readFileSync(scriptCandidate, 'utf8');
          res.writeHead(200, {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'public, max-age=300'
          });
          return res.end(content);
        }
      }

      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          service: SERVICE_NAME,
          brand: BRAND_NAME,
          version: SERVICE_VERSION,
          clients: Object.keys(store.clients || {}).length,
          publicLeads: Array.isArray(store.publicLeads) ? store.publicLeads.length : 0,
          smtpConfigured: isSmtpConfigured(env),
          uptimeSeconds: Math.max(0, Math.floor((Date.now() - serverStartedAtMs) / 1000)),
          timestamp: new Date().toISOString(),
        });
        return;
      }

      // Admin Passcode Verification (POST /api/admin/verify-passcode, CORS-enabled)
      if (method === 'POST' && pathname === '/api/admin/verify-passcode') {
        const { data } = await readRequestBody(req);
        const authHeader = String(req.headers.authorization || '');
        const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
        const bearerToken = bearerMatch ? bearerMatch[1].trim() : '';
        const hasBodyPasscode =
          data &&
          typeof data === 'object' &&
          data.passcode !== undefined &&
          data.passcode !== null &&
          String(data.passcode).trim() !== '';
        const candidate = hasBodyPasscode ? String(data.passcode).trim() : bearerToken;
        if (safeEqualToken(candidate, adminPasscode)) {
          sendJson(res, 200, { ok: true });
        } else {
          sendJson(res, 401, { ok: false, error: 'Invalid passcode' });
        }
        return;
      }

      // Public Website & Chat Lead Intake (POST /api/public/lead)
      if (method === 'POST' && pathname === '/api/public/lead') {
        const rateStatus = checkLeadRateLimit(getClientIp(req));
        if (!rateStatus.allowed) {
          sendJson(
            res,
            429,
            {
              ok: false,
              error: 'Too Many Requests',
              message: 'Submission rate limit reached. Please wait a few minutes and try again.',
            },
            { 'Retry-After': String(rateStatus.retryAfterSec) }
          );
          return;
        }

        const { data } = await readRequestBody(req);
        const hpValue = String(data._hp ?? data.honeypot ?? '').trim();
        if (hpValue.length > 0) {
          sendJson(res, 200, { ok: true, ignored: true });
          return;
        }

        const cap = (v, maxLen) =>
          String(v ?? '')
            .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
            .trim()
            .slice(0, maxLen);

        const cleanName = cap(data.name ?? data['contact[name]'], 120);
        const cleanBusiness = cap(data.business ?? data.company ?? data['contact[business]'], 160);
        const cleanEmail = cap(data.email ?? data['contact[email]'], 180);
        const cleanPhone = cap(data.phone ?? data['contact[phone]'], 40);
        const cleanWebsite = cap(data.website ?? data['contact[website]'], 300);
        const cleanLocation = cap(data.location ?? data['contact[location]'], 160);
        const cleanIndustry = cap(data.industry ?? data['contact[industry]'], 100);
        const cleanScope = cap(data.scope ?? data['contact[scope]'], 600);
        const cleanEstimatedSetup = cap(data.estimatedSetup ?? data['contact[estimatedSetup]'], 40);
        const cleanEstimatedMonthly = cap(data.estimatedMonthly ?? data['contact[estimatedMonthly]'], 40);
        const cleanMessage = cap(data.message ?? data.body ?? data['contact[body]'], 3000);
        const cleanSource = cap(data.source || 'website-form', 120) || 'website-form';
        const cleanPageUrl = cap(data.pageUrl ?? data.url, 500);
        const cleanTicketId =
          cap(data.ticketId, 40) || `RV-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

        const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
        const hasValidEmail = Boolean(cleanEmail && emailPattern.test(cleanEmail));
        if (cleanEmail && !hasValidEmail) {
          sendJson(res, 400, { ok: false, error: 'Please provide a valid email address.' });
          return;
        }
        if (!cleanEmail && !cleanPhone && !cleanMessage && !(cleanName && cleanBusiness)) {
          sendJson(res, 400, {
            ok: false,
            error: 'Please provide your email, phone number, or project message.',
          });
          return;
        }

        const nowIso = new Date().toISOString();
        const leadId = `lead_${crypto.randomUUID().slice(0, 12)}`;
        const leadRecord = {
          id: leadId,
          ticketId: cleanTicketId,
          name: cleanName,
          business: cleanBusiness,
          email: cleanEmail,
          phone: cleanPhone,
          ...(cleanWebsite ? { website: cleanWebsite } : {}),
          ...(cleanLocation ? { location: cleanLocation } : {}),
          industry: cleanIndustry,
          scope: cleanScope,
          estimatedSetup: cleanEstimatedSetup,
          estimatedMonthly: cleanEstimatedMonthly,
          message: cleanMessage,
          source: cleanSource,
          pageUrl: cleanPageUrl,
          status: 'new',
          notes: '',
          emailDispatched: false,
          emailMode: 'pending',
          autoReplySent: false,
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        if (!Array.isArray(store.publicLeads)) store.publicLeads = [];
        store.publicLeads.unshift(leadRecord);
        if (store.publicLeads.length > MAX_PUBLIC_LEADS) {
          store.publicLeads.length = MAX_PUBLIC_LEADS;
        }

        const agencyEmail = store.settings?.agencyEmail || 'connect@rivvak.com';
        const alertLines = [
          `New Rivvak Media Public Lead — Ref #${cleanTicketId}`,
          `Lead ID: ${leadId}`,
          `Name: ${cleanName || '(not provided)'}`,
          `Business: ${cleanBusiness || '(not provided)'}`,
          `Email: ${cleanEmail || '(not provided)'}`,
          `Phone: ${cleanPhone || '(not provided)'}`,
          ...(cleanWebsite ? [`Website: ${cleanWebsite}`] : []),
          ...(cleanLocation ? [`Location: ${cleanLocation}`] : []),
          `Industry: ${cleanIndustry || '(not specified)'}`,
          `Scope: ${cleanScope || '(not specified)'}`,
          `Estimated Setup: ${cleanEstimatedSetup || '(not specified)'}`,
          `Estimated Monthly: ${cleanEstimatedMonthly || '(not specified)'}`,
          `Source: ${cleanSource}`,
          `Page URL: ${cleanPageUrl || '(not specified)'}`,
          `Submitted At: ${nowIso}`,
          '',
          'Message / Project Notes:',
          cleanMessage || '(no additional message)',
        ];

        let emailDispatched = false;
        let mode = 'dry_run_queued';
        try {
          const alertRes = await sendTransactionalEmail(
            {
              to: agencyEmail,
              subject: `[Rivvak Lead #${cleanTicketId}] ${cleanBusiness || cleanName || cleanEmail || 'New Inquiry'}`,
              text: alertLines.join('\n'),
              replyTo: hasValidEmail ? cleanEmail : undefined,
            },
            { env, fetchImpl, smtpSendImpl }
          );
          if (alertRes.ok && (alertRes.mode === 'live_resend' || alertRes.mode === 'live_smtp')) {
            emailDispatched = true;
            mode = alertRes.mode;
          } else if (!alertRes.ok) {
            emailDispatched = false;
            mode = alertRes.mode || 'email_error';
          } else {
            emailDispatched = false;
            mode = 'dry_run_queued';
          }
        } catch (_) {
          emailDispatched = false;
          mode = 'email_error';
        }

        leadRecord.emailDispatched = emailDispatched;
        leadRecord.emailMode = mode;

        if (hasValidEmail && env.AUTO_REPLY_LEADS !== 'false' && isLiveEmailConfigured(env) && emailDispatched) {
          try {
            const greetingName = cleanName || cleanBusiness || 'there';
            const receiptLines = [
              `Hi ${greetingName},`,
              '',
              `Thanks for reaching out to Rivvak Media! We received your project request (Ref #${cleanTicketId}).`,
              ...(cleanScope ? [`Selected Scope: ${cleanScope}`] : []),
              ...(cleanEstimatedSetup
                ? [
                    `Estimated Setup: ${cleanEstimatedSetup}${
                      cleanEstimatedMonthly ? ` | Optional Retainer: ${cleanEstimatedMonthly}` : ''
                    }`,
                  ]
                : []),
              '',
              'What happens next:',
              '- Mason Pilger & Aiden Strompf are reviewing your notes and existing site.',
              '- You can expect a response shortly with your 72-hour free staging preview timeline.',
              '',
              'Questions in the meantime? Reply directly to connect@rivvak.com or visit https://rivvak.com/.',
              '',
              '— Rivvak Media',
              'West Palm Beach & South Florida | https://rivvak.com/',
            ];
            const replyRes = await sendTransactionalEmail(
              {
                to: cleanEmail,
                from: 'Rivvak Media <connect@rivvak.com>',
                replyTo: 'connect@rivvak.com',
                subject: `We received your Rivvak Media inquiry (Ref #${cleanTicketId})`,
                text: receiptLines.join('\n'),
              },
              { env, fetchImpl, smtpSendImpl }
            );
            leadRecord.autoReplySent = Boolean(
              replyRes.ok && (replyRes.mode === 'live_resend' || replyRes.mode === 'live_smtp')
            );
          } catch (_) {
            leadRecord.autoReplySent = false;
          }
        }

        if (!data.analyticsTracked) {
          recordAnalyticsEvent(
            store,
            {
              type: 'conversion',
              path: cleanPageUrl || '/',
              client: data.client || undefined,
              source: cleanSource || 'website-form',
              label: cleanTicketId,
            },
            req
          );
        }

        await saveStore(storePath, store, env);
        sendJson(res, 201, {
          ok: true,
          leadId,
          ticketId: cleanTicketId,
          emailDispatched,
          mode,
        });
        return;
      }

      // First-Party Analytics Beacon Intake (POST /api/public/track, CORS-enabled)
      if (method === 'POST' && pathname === '/api/public/track') {
        const trackRate = checkTrackRateLimit(getClientIp(req));
        if (!trackRate.allowed) {
          sendJson(
            res,
            429,
            { ok: false, error: 'Too Many Requests', message: 'Analytics rate limit reached.' },
            { 'Retry-After': String(trackRate.retryAfterSec) }
          );
          return;
        }
        const { data } = await readRequestBody(req);
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          sendJson(res, 400, { ok: false, error: 'JSON payload object required.' });
          return;
        }
        const hpVal = String(data._hp ?? data.honeypot ?? '').trim();
        if (hpVal.length > 0) {
          sendJson(res, 200, { ok: true, ignored: true });
          return;
        }
        const recorded = recordAnalyticsEvent(store, data, req);
        await saveStore(storePath, store, env);
        sendJson(res, 200, { ok: true, recorded: true, ...recorded });
        return;
      }

      // Stripe Webhook Receiver (POST /webhooks/stripe or /webhooks/stripe?client=<slug>)
      if (method === 'POST' && pathname === '/webhooks/stripe') {
        const { raw, data } = await readRequestBody(req);
        const queryClientSlug = String(queryParams.client || '').trim();
        const queryMatchedClient = queryClientSlug && store.clients[queryClientSlug] ? store.clients[queryClientSlug] : null;
        const stripeSecret =
          String(queryMatchedClient?.stripeConfig?.webhookSecret || '').trim() || env.STRIPE_WEBHOOK_SECRET || '';
        if (stripeSecret) {
          const toleranceSec =
            env.STRIPE_WEBHOOK_TOLERANCE_SEC !== undefined ? Number(env.STRIPE_WEBHOOK_TOLERANCE_SEC) : 300;
          const sigResult = verifyStripeSignature(
            raw,
            req.headers['stripe-signature'],
            stripeSecret,
            Number.isFinite(toleranceSec) ? toleranceSec : 300
          );
          if (!sigResult.valid) {
            sendJson(res, 400, { ok: false, error: 'Invalid Stripe-Signature', reason: sigResult.reason });
            return;
          }
        }

        const eventType = String(data.type || '');
        const obj = (data.data && data.data.object) || data.object || {};
        const nowIso = new Date().toISOString();
        const eventId = String(data.id || `evt_${crypto.randomUUID().slice(0, 12)}`);
        const candidateSlug = String(obj.metadata?.clientSlug || obj.metadata?.slug || obj.client_reference_id || '').trim();
        const customerEmail = String(obj.customer_email || obj.customer_details?.email || '').trim().toLowerCase();
        const customerId = String(obj.customer || '').trim();

        let matchedClient = queryMatchedClient;
        if (!matchedClient && candidateSlug && store.clients[candidateSlug]) {
          matchedClient = store.clients[candidateSlug];
        } else if (!matchedClient && customerEmail) {
          matchedClient =
            Object.values(store.clients || {}).find((c) => normEmail(c.email) === customerEmail) || null;
        } else if (!matchedClient && customerId) {
          matchedClient =
            Object.values(store.clients || {}).find((c) => c.stripeCustomerId && c.stripeCustomerId === customerId) ||
            null;
        }

        const amountCents = Number(obj.amount_paid ?? obj.amount_total ?? obj.amount_due ?? 0) || 0;
        const currency = String(obj.currency || 'usd').toLowerCase();
        const stripeRecord = {
          id: eventId,
          type: eventType,
          handled: HANDLED_STRIPE_EVENTS.has(eventType),
          clientSlug: matchedClient ? matchedClient.slug : null,
          customerEmail,
          customerId,
          subscriptionId: String(obj.subscription || (eventType === 'customer.subscription.deleted' ? obj.id || '' : '')),
          amountCents,
          currency,
          status: String(obj.payment_status || obj.status || ''),
          verified: Boolean(stripeSecret),
          receivedAt: nowIso,
        };

        if (!Array.isArray(store.stripeEvents)) store.stripeEvents = [];
        store.stripeEvents.unshift(stripeRecord);
        if (store.stripeEvents.length > MAX_STRIPE_EVENTS) {
          store.stripeEvents.length = MAX_STRIPE_EVENTS;
        }

        if (matchedClient && HANDLED_STRIPE_EVENTS.has(eventType)) {
          if (!matchedClient.billing || typeof matchedClient.billing !== 'object') {
            matchedClient.billing = {};
          }
          if (!Array.isArray(matchedClient.paymentRecords)) {
            matchedClient.paymentRecords = [];
          }
          if (!Array.isArray(matchedClient.executionLogs)) {
            matchedClient.executionLogs = [];
          }

          if (customerId) matchedClient.stripeCustomerId = customerId;
          if (stripeRecord.subscriptionId) matchedClient.billing.subscriptionId = stripeRecord.subscriptionId;

          if (eventType === 'checkout.session.completed') {
            matchedClient.billing.status = 'active';
            matchedClient.billing.lastPaymentAt = nowIso;
            matchedClient.billing.lastEventType = eventType;
          } else if (eventType === 'invoice.paid') {
            matchedClient.billing.status = 'active';
            matchedClient.billing.lastPaidAt = nowIso;
            matchedClient.billing.lastAmountCents = amountCents;
            matchedClient.billing.lastEventType = eventType;
          } else if (eventType === 'invoice.payment_failed') {
            matchedClient.billing.status = 'past_due';
            matchedClient.billing.lastFailedAt = nowIso;
            matchedClient.billing.lastEventType = eventType;
          } else if (eventType === 'customer.subscription.deleted') {
            matchedClient.billing.status = 'canceled';
            matchedClient.billing.canceledAt = nowIso;
            matchedClient.billing.lastEventType = eventType;
          }

          matchedClient.paymentRecords.unshift({
            eventId,
            type: eventType,
            amountCents,
            currency,
            billingStatus: matchedClient.billing.status,
            recordedAt: nowIso,
          });
          if (matchedClient.paymentRecords.length > 100) {
            matchedClient.paymentRecords.length = 100;
          }

          matchedClient.executionLogs.push({
            id: `log_${crypto.randomUUID().slice(0, 8)}`,
            workflowId: 'stripe_webhook',
            workflowName: `Stripe Event: ${eventType}`,
            channel: 'Stripe',
            to: customerEmail || matchedClient.slug,
            message: `${eventType} (${(amountCents / 100).toFixed(2)} ${currency.toUpperCase()}) -> status ${matchedClient.billing.status}`,
            mode: stripeSecret ? 'verified_stripe' : 'unverified_stripe',
            missingEnv: stripeSecret ? [] : ['STRIPE_WEBHOOK_SECRET'],
            ranAt: nowIso,
          });
        }

        await saveStore(storePath, store, env);
        sendJson(res, 200, {
          ok: true,
          received: true,
          eventId,
          type: eventType,
          handled: HANDLED_STRIPE_EVENTS.has(eventType),
          clientSlug: matchedClient ? matchedClient.slug : null,
        });
        return;
      }

      // Meta Webhook Verification Challenge (GET)
      if (method === 'GET' && pathname === '/webhooks/meta') {
        const mode = queryParams['hub.mode'];
        const token = queryParams['hub.verify_token'];
        const challenge = queryParams['hub.challenge'];
        if (mode === 'subscribe' && token === metaVerifyToken && challenge !== undefined) {
          sendText(res, 200, String(challenge));
        } else {
          sendJson(res, 403, { error: 'Meta verify_token mismatch' });
        }
        return;
      }

      // Inbound Twilio SMS Webhook (POST)
      if (method === 'POST' && pathname === '/webhooks/twilio') {
        const { data } = await readRequestBody(req);
        const from = data.From || data.from || '';
        const to = data.To || data.to || '';
        const body = data.Body || data.body || '';
        const sid = data.MessageSid || data.SmsSid || '';
        if (!from || !body) {
          sendJson(res, 400, { error: 'Twilio payload requires From and Body' });
          return;
        }
        const client = matchInboundClient(store, { slug: queryParams.client, toPhone: to });
        if (!client) {
          sendJson(res, 404, { error: 'No matching client found for inbound SMS' });
          return;
        }
        const matchedContact = (client.contacts || []).find((c) => normPhone(c.phone) === normPhone(from));
        const { thread, msg } = appendInboxMessage(client, {
          channel: 'SMS',
          contactName: matchedContact?.name || from,
          contactPhone: from,
          sender: from,
          body,
          direction: 'inbound',
          deliveryMode: 'inbound_twilio',
          sid,
        });
        await saveStore(storePath, store, env);
        sendJson(res, 200, {
          ok: true,
          clientSlug: client.slug,
          threadId: thread.id,
          messageId: msg.id,
          channel: 'SMS',
          unread: thread.unread,
        });
        return;
      }

      // Inbound Meta IG DM Webhook (POST)
      if (method === 'POST' && pathname === '/webhooks/meta') {
        const { data } = await readRequestBody(req);
        const events = [];

        if (Array.isArray(data.entry)) {
          for (const entry of data.entry) {
            if (Array.isArray(entry.messaging)) {
              for (const m of entry.messaging) {
                const text = m.message?.text || m.text || '';
                if (!text) continue;
                events.push({
                  senderId: m.sender?.id || 'ig_user',
                  recipientId: m.recipient?.id || entry.id || '',
                  text,
                  senderName: m.sender?.username || m.sender?.name || m.sender?.id || 'Instagram User',
                  mid: m.message?.mid || '',
                });
              }
            } else if (Array.isArray(entry.changes)) {
              for (const ch of entry.changes) {
                const v = ch.value || {};
                const text = v.message?.text || v.text || '';
                if (!text) continue;
                events.push({
                  senderId: v.sender?.id || v.from?.id || 'ig_user',
                  recipientId: v.recipient?.id || entry.id || '',
                  text,
                  senderName: v.from?.username || v.sender?.id || 'Instagram User',
                  mid: v.message?.mid || '',
                });
              }
            }
          }
        } else if (data.text || data.body || data.message) {
          events.push({
            senderId: data.senderId || 'ig_user',
            recipientId: data.recipientId || '',
            text: data.text || data.body || data.message,
            senderName: data.senderName || data.senderId || 'Instagram User',
            mid: data.mid || '',
          });
        }

        if (events.length === 0) {
          sendJson(res, 200, { ok: true, processed: 0 });
          return;
        }

        const updatedThreads = [];
        for (const ev of events) {
          const client = matchInboundClient(store, { slug: queryParams.client, igUserId: ev.recipientId });
          if (!client) continue;
          const { thread } = appendInboxMessage(client, {
            channel: 'Instagram DM',
            contactName: ev.senderName,
            contactHandle: ev.senderName.startsWith('@') ? ev.senderName : undefined,
            recipientId: ev.senderId,
            sender: ev.senderName,
            body: ev.text,
            direction: 'inbound',
            deliveryMode: 'inbound_meta',
            sid: ev.mid,
          });
          updatedThreads.push({ clientSlug: client.slug, threadId: thread.id, unread: thread.unread });
        }
        await saveStore(storePath, store, env);
        sendJson(res, 200, { ok: true, processed: updatedThreads.length, updatedThreads });
        return;
      }

      // Inbound Google Business Profile Review Webhook (POST)
      if (method === 'POST' && pathname === '/webhooks/gbp-review') {
        const { data } = await readRequestBody(req);
        const reviewerName = data.reviewerName || data.reviewer || 'Google Reviewer';
        const rating = Number(data.rating || 5);
        const comment = data.comment || data.text || data.body || `${rating}-star Google rating received.`;
        const client = matchInboundClient(store, {
          slug: data.clientSlug || queryParams.client,
          locationName: data.locationName,
        });
        if (!client) {
          sendJson(res, 404, { error: 'No matching client found for GBP review' });
          return;
        }
        const { thread, msg } = appendInboxMessage(client, {
          channel: 'Google Reviews',
          contactName: `${reviewerName} (${rating}★ Google Review)`,
          rating,
          sender: reviewerName,
          body: comment,
          direction: 'inbound',
          deliveryMode: 'inbound_gbp',
          sid: data.reviewId || '',
        });
        await saveStore(storePath, store, env);
        sendJson(res, 200, {
          ok: true,
          clientSlug: client.slug,
          threadId: thread.id,
          messageId: msg.id,
          channel: 'Google Reviews',
          unread: thread.unread,
        });
        return;
      }

      // Inbound Vapi Voice AI Webhook (POST /webhooks/vapi)
      if (method === 'POST' && pathname === '/webhooks/vapi') {
        const expectedSecret = String(env.VAPI_WEBHOOK_SECRET || '').trim();
        if (expectedSecret) {
          const provided = String(req.headers['x-vapi-secret'] || '').trim();
          if (!safeEqualToken(provided, expectedSecret)) {
            sendJson(res, 401, { ok: false, error: 'Invalid Vapi webhook secret' });
            return;
          }
        }
        const { data } = await readRequestBody(req);
        const result = opsEngine.processVapiWebhook(store, data || {});
        if (!result.ok) {
          sendJson(res, 400, result);
          return;
        }
        await saveStore(storePath, store, env);
        sendJson(res, 200, result);
        return;
      }

      // --- Authenticated API Routes (/api/state, /api/admin/*, /api/client/*) ---
      if (!pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'Not Found' });
        return;
      }

      const auth = authenticateRequest(req, store, adminPasscode);
      if (!auth) {
        sendJson(res, 401, { error: 'Unauthorized', message: 'Valid Authorization: Bearer token required.' });
        return;
      }

      // Admin-only routes: /api/state and /api/admin/*
      if (pathname === '/api/state' || pathname.startsWith('/api/admin')) {
        if (auth.role !== 'admin') {
          sendJson(res, 403, { error: 'Forbidden', message: 'Admin privileges required.' });
          return;
        }

        if (method === 'GET' && pathname === '/api/state') {
          sendJson(res, 200, {
            ok: true,
            role: 'admin',
            settings: store.settings,
            adminState: store.adminState,
            clients: sanitizeClientsMap(store.clients),
            updatedAt: store.updatedAt,
          });
          return;
        }

        if (method === 'PUT' && pathname === '/api/state') {
          const { data } = await readRequestBody(req);
          if (data.settings && typeof data.settings === 'object') {
            store.settings = { ...store.settings, ...data.settings };
          }
          if (data.adminState && typeof data.adminState === 'object') {
            store.adminState = { ...store.adminState, ...data.adminState };
          }
          if (data.clients && typeof data.clients === 'object') {
            for (const [slug, incoming] of Object.entries(data.clients)) {
              const prev = store.clients[slug] || {};
              const preservedStripe = mergePreservedStripeConfig(prev.stripeConfig, incoming.stripeConfig);
              const nextClient = {
                ...prev,
                ...incoming,
                slug,
                ...(preservedStripe ? { stripeConfig: preservedStripe } : {}),
              };
              nextClient.onboarding = normalizeOnboarding(nextClient.onboarding, nextClient);
              store.clients[slug] = nextClient;
            }
          }
          await saveStore(storePath, store, env);
          sendJson(res, 200, { ok: true, updatedAt: store.updatedAt, clientCount: Object.keys(store.clients).length });
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/clients') {
          sendJson(res, 200, { ok: true, clients: sanitizeClientsMap(store.clients) });
          return;
        }

        if (method === 'POST' && pathname === '/api/admin/clients') {
          const { data } = await readRequestBody(req);
          const slug = String(data.slug || data.business || '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '');
          if (!slug) {
            sendJson(res, 400, { error: 'Client business or slug is required' });
            return;
          }
          if (store.clients[slug]) {
            sendJson(res, 409, { error: `Client slug "${slug}" already exists` });
            return;
          }
          const created = {
            slug,
            id: data.id || `c_${slug.replace(/-/g, '_')}`,
            business: data.business || slug,
            owner: data.owner || '',
            phone: data.phone || '',
            email: data.email || '',
            location: data.location || '',
            accessCode: data.accessCode || `${slug.toUpperCase().slice(0, 8)}-2026`,
            assignedDemos: Array.isArray(data.assignedDemos) ? data.assignedDemos : [],
            customUrl: data.customUrl || '',
            webhookUrl: data.webhookUrl || '',
            twilioNumber: data.twilioNumber || '',
            igUserId: data.igUserId || '',
            modules: data.modules || createDefaultStore(env).clients['clean-results'].modules,
            campaigns: data.campaigns || [],
            leadSources: data.leadSources || [],
            bookings: data.bookings || [],
            workflows: data.workflows || [],
            contacts: data.contacts || [],
            inboxThreads: data.inboxThreads || [],
            opportunities: data.opportunities || [],
            marketing: data.marketing || { mediaAssets: [], scheduledPosts: [], brandBoard: {}, templates: [] },
            executionLogs: [],
            outboundQueue: [],
            processedScheduleKeys: {},
          };
          created.onboarding = normalizeOnboarding(
            data.onboarding ? data.onboarding : createDefaultOnboarding(data, created),
            created
          );
          store.clients[slug] = created;
          await saveStore(storePath, store, env);
          sendJson(res, 201, { ok: true, slug, client: sanitizeClientForResponse(created) });
          return;
        }

        if (method === 'POST' && pathname === '/api/admin/clients/onboard') {
          const { data } = await readRequestBody(req);
          const slug = String(data.slug || data.business || '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '');
          if (!slug) {
            sendJson(res, 400, { ok: false, error: 'Client business or slug is required' });
            return;
          }

          const nowIso = new Date().toISOString();
          const existing = store.clients[slug] || null;
          const isNew = !existing;
          const codePrefix = slug.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'RIVVAK';
          const generatedCode = `${codePrefix}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

          let client;
          if (existing) {
            const preservedStripe = mergePreservedStripeConfig(existing.stripeConfig, data.stripeConfig);
            client = {
              ...existing,
              ...(data.business !== undefined ? { business: String(data.business || existing.business).trim() } : {}),
              ...(data.owner !== undefined || data.contactName !== undefined || data.name !== undefined
                ? { owner: String(data.owner ?? data.contactName ?? data.name ?? existing.owner ?? '').trim() }
                : {}),
              ...(data.phone !== undefined ? { phone: String(data.phone || '').trim() } : {}),
              ...(data.email !== undefined ? { email: String(data.email || '').trim() } : {}),
              ...(data.location !== undefined ? { location: String(data.location || '').trim() } : {}),
              ...(data.customUrl !== undefined ? { customUrl: String(data.customUrl || '').trim() } : {}),
              ...(Array.isArray(data.assignedDemos) ? { assignedDemos: data.assignedDemos } : {}),
              accessCode: data.accessCode ? String(data.accessCode).trim() : existing.accessCode || generatedCode,
              slug,
              ...(preservedStripe ? { stripeConfig: preservedStripe } : {}),
            };
            client.onboarding = mergeOnboardingUpdates(existing.onboarding, data, client);
          } else {
            client = {
              slug,
              id: data.id || `c_${slug.replace(/-/g, '_')}`,
              business: String(data.business || slug).trim(),
              owner: String(data.owner ?? data.contactName ?? data.name ?? '').trim(),
              phone: String(data.phone || '').trim(),
              email: String(data.email || '').trim(),
              location: String(data.location || '').trim(),
              accessCode: data.accessCode ? String(data.accessCode).trim() : generatedCode,
              assignedDemos: Array.isArray(data.assignedDemos) ? data.assignedDemos : [],
              customUrl: String(data.customUrl || '').trim(),
              webhookUrl: String(data.webhookUrl || '').trim(),
              twilioNumber: String(data.twilioNumber || '').trim(),
              igUserId: String(data.igUserId || '').trim(),
              modules: data.modules || createDefaultStore(env).clients['clean-results'].modules,
              campaigns: Array.isArray(data.campaigns) ? data.campaigns : [],
              leadSources: Array.isArray(data.leadSources) ? data.leadSources : [],
              bookings: Array.isArray(data.bookings) ? data.bookings : [],
              workflows: Array.isArray(data.workflows) ? data.workflows : [],
              contacts: Array.isArray(data.contacts) ? data.contacts : [],
              inboxThreads: Array.isArray(data.inboxThreads) ? data.inboxThreads : [],
              opportunities: Array.isArray(data.opportunities) ? data.opportunities : [],
              marketing: data.marketing || { mediaAssets: [], scheduledPosts: [], brandBoard: {}, templates: [] },
              executionLogs: [],
              outboundQueue: [],
              processedScheduleKeys: {},
            };
            client.onboarding = normalizeOnboarding(createDefaultOnboarding(data, client), client);
          }

          if (client.onboarding.shopifyInvoice.monthlyUsd > 0) {
            client.retainer = client.onboarding.shopifyInvoice.monthlyUsd;
          }

          const { portalUrl, portalMagicUrl } = buildClientPortalUrls(slug, client.accessCode);
          if (!data.portalUrl) {
            client.onboarding.portalUrl = portalUrl;
          }

          if (data.createShopifyInvoice === true) {
            const invRes = await createShopifyDraftOrderInvoice(env, {
              business: client.business,
              owner: client.owner,
              email: client.email,
              phone: client.phone,
              slug,
              setupUsd: client.onboarding.shopifyInvoice.setupUsd,
              monthlyUsd: client.onboarding.shopifyInvoice.monthlyUsd,
              totalUsd: client.onboarding.shopifyInvoice.totalUsd,
              scopeSummary: client.onboarding.agreement.scopeSummary,
              lineItems: Array.isArray(data.lineItems) ? data.lineItems : undefined,
              sendInvoiceEmail: Boolean(data.sendInvoiceEmail),
              dryRun: Boolean(data.dryRun),
              fetchImpl,
              cache: analyticsCache,
            });
            if (invRes.ok) {
              client.onboarding.shopifyInvoice = normalizeOnboarding(
                {
                  ...client.onboarding,
                  shopifyInvoice: {
                    ...client.onboarding.shopifyInvoice,
                    draftOrderId: invRes.draftOrderId ?? client.onboarding.shopifyInvoice.draftOrderId,
                    orderId: invRes.orderId ?? client.onboarding.shopifyInvoice.orderId,
                    invoiceNumber: invRes.invoiceNumber || client.onboarding.shopifyInvoice.invoiceNumber,
                    invoiceUrl: invRes.invoiceUrl || client.onboarding.shopifyInvoice.invoiceUrl,
                    status: invRes.status || 'open',
                    mode: invRes.mode,
                    sentAt: invRes.sentAt || client.onboarding.shopifyInvoice.sentAt,
                    lastSyncedAt: nowIso,
                  },
                },
                client
              ).shopifyInvoice;
            } else {
              client.onboarding.shopifyInvoice.mode = invRes.mode || 'shopify_error';
              client.onboarding.shopifyInvoice.lastSyncedAt = nowIso;
            }
          }

          let welcomeEmail = null;
          if (data.sendWelcomeEmail === true) {
            const targetEmail = String(data.welcomeEmailTo || client.email || '').trim();
            if (targetEmail) {
              const mailPayload = buildFirstHourWelcomeEmail({
                client,
                portalUrl: client.onboarding.portalUrl,
                portalMagicUrl,
              });
              welcomeEmail = await dispatchOnboardingEmail(
                {
                  to: targetEmail,
                  ...mailPayload,
                  dryRun: Boolean(data.dryRun),
                },
                { env, fetchImpl, smtpSendImpl }
              );
              if (welcomeEmail.ok) {
                client.onboarding.welcome.sentAt = nowIso;
                client.onboarding.welcome.lastEmailMode = welcomeEmail.mode;
                if (client.onboarding.agreement.status === 'draft') {
                  client.onboarding.agreement.status = 'sent';
                }
              }
            } else {
              welcomeEmail = {
                ok: false,
                skipped: true,
                mode: 'missing_recipient_email',
                error: 'Client email is required to send welcome email',
              };
            }
          }

          store.clients[slug] = client;
          await saveStore(storePath, store, env);
          sendJson(res, isNew ? 201 : 200, {
            ok: true,
            isNew,
            slug,
            accessCode: client.accessCode,
            portalMagicUrl,
            portalUrl: client.onboarding.portalUrl,
            shopifyInvoice: client.onboarding.shopifyInvoice,
            welcomeEmail,
            client: sanitizeClientForResponse(client),
          });
          return;
        }

        if (method === 'POST' && pathname === '/api/admin/scheduler/tick') {
          const { data } = await readRequestBody(req);
          const tickRes = await runSchedulerTick(data.clientSlug || null, {
            store,
            storePath,
            now: data.now,
            env,
            fetchImpl,
            smtpSendImpl,
          });
          if (tickRes.processedCount > 0) await saveStore(storePath, store, env);
          sendJson(res, 200, tickRes);
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/leads') {
          const leads = Array.isArray(store.publicLeads) ? store.publicLeads : [];
          const statusFilter = queryParams.status ? String(queryParams.status).trim().toLowerCase() : '';
          const filtered = statusFilter ? leads.filter((l) => String(l.status || '').toLowerCase() === statusFilter) : leads;
          sendJson(res, 200, { ok: true, total: filtered.length, leads: filtered });
          return;
        }

        const adminLeadMatch = pathname.match(/^\/api\/admin\/leads\/([a-zA-Z0-9_-]+)$/);
        if (adminLeadMatch && method === 'PATCH') {
          const leadId = adminLeadMatch[1];
          const leads = Array.isArray(store.publicLeads) ? store.publicLeads : [];
          const lead = leads.find((l) => l.id === leadId || l.ticketId === leadId);
          if (!lead) {
            sendJson(res, 404, { ok: false, error: 'Lead not found' });
            return;
          }
          const { data } = await readRequestBody(req);
          if (data.status !== undefined) {
            const nextStatus = String(data.status).trim().toLowerCase();
            if (!VALID_LEAD_STATUSES.has(nextStatus)) {
              sendJson(res, 400, {
                ok: false,
                error: 'Invalid status. Allowed values: new, contacted, qualified, won, archived',
              });
              return;
            }
            lead.status = nextStatus;
          }
          if (data.notes !== undefined) {
            lead.notes = String(data.notes ?? '').trim().slice(0, 3000);
          }
          lead.updatedAt = new Date().toISOString();
          await saveStore(storePath, store, env);
          sendJson(res, 200, { ok: true, lead });
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/email-inbox') {
          const imapHost = env.IMAP_HOST || env.SMTP_HOST || '';
          const imapPort = Number(env.IMAP_PORT || 993);
          const imapUser = env.IMAP_USER || env.SMTP_USER || '';
          const imapPass = env.IMAP_PASS || env.SMTP_PASS || '';
          const limit = queryParams.limit ? Number(queryParams.limit) : 12;
          if (!imapHost || !imapUser || !imapPass) {
            sendJson(res, 200, {
              ok: true,
              mode: 'dry_run_unconfigured',
              messages: [],
            });
            return;
          }
          const isLoopbackPlain =
            env.IMAP_PLAIN === 'true' && (imapHost === '127.0.0.1' || imapHost === 'localhost');
          try {
            const summary = await fetchImapInboxSummary({
              host: imapHost,
              port: imapPort,
              user: imapUser,
              pass: imapPass,
              limit,
              timeoutMs: 8000,
              plain: isLoopbackPlain,
              tlsOptions: options.imapTlsOptions,
              connectFn: options.imapConnectFn,
            });
            sendJson(res, 200, summary);
          } catch (err) {
            sendJson(res, 502, {
              ok: false,
              mode: 'imap_error',
              error: err.message || 'IMAP fetch failed',
              messages: [],
            });
          }
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/integrations') {
          const report = buildIntegrationsStatus(env);
          report.matrix = opsEngine.buildIntegrationConnectionMatrix(store, env);
          sendJson(res, 200, report);
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/ops/dashboard') {
          const payload = opsEngine.buildOpsDashboardPayload({ store, env });
          sendJson(res, 200, payload);
          return;
        }

        if (method === 'POST' && pathname === '/api/admin/ops/warm-previews/sync') {
          const { data } = await readRequestBody(req);
          const leadsMap = (data && typeof data.leads === 'object' && data.leads) ? data.leads : data;
          const result = opsEngine.syncWarmPreviews(store, leadsMap || {}, 'owner');
          await saveStore(storePath, store, env);
          sendJson(res, 200, result);
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/vapi/calls') {
          const limit = queryParams.limit ? Number(queryParams.limit) : 25;
          const staleMinutes = queryParams.staleMinutes ? Number(queryParams.staleMinutes) : 20;
          const result = await opsEngine.reconcileVapiCalls({
            store,
            env,
            fetchImpl,
            limit,
            staleMinutes,
          });
          await saveStore(storePath, store, env);
          sendJson(res, 200, result);
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/communications') {
          const refresh = queryParams.refresh === '1' || queryParams.refresh === 'true';
          const limit = queryParams.limit ? Number(queryParams.limit) : 25;
          let emailRes;
          if (refresh || Object.keys(opsEngine.ensureOpsStore(store).emailRecords).length === 0) {
            emailRes = await opsEngine.reconcileEmailCommunications({
              store,
              env,
              limit,
              imapFetcher: options.imapFoldersFetcher,
              tlsOptions: options.imapTlsOptions,
              connectFn: options.imapConnectFn,
            });
            await saveStore(storePath, store, env);
          } else {
            const ops = opsEngine.ensureOpsStore(store);
            emailRes = opsEngine.buildOpsDashboardPayload({ store, env }).communications.email;
            emailRes.lastSyncAt = ops.emailSync.lastSyncAt;
          }
          let vapiRes;
          if (refresh) {
            vapiRes = await opsEngine.reconcileVapiCalls({ store, env, fetchImpl, limit });
            await saveStore(storePath, store, env);
          } else {
            vapiRes = opsEngine.buildOpsDashboardPayload({ store, env }).communications.vapi;
          }
          sendJson(res, 200, {
            ok: true,
            email: emailRes,
            vapi: vapiRes,
            unmatchedCount: emailRes.unmatchedCount || 0,
            timestamp: new Date().toISOString(),
          });
          return;
        }

        if (method === 'POST' && pathname === '/api/admin/communications/import') {
          const { data } = await readRequestBody(req);
          const events = Array.isArray(data?.events) ? data.events : [];
          const provider = String(data?.provider || 'privateemail');
          const resIng = opsEngine.ingestEmailEvents(store, events, provider);
          await saveStore(storePath, store, env);
          sendJson(res, 200, { ok: true, ...resIng });
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/jobs') {
          const ops = opsEngine.ensureOpsStore(store);
          sendJson(res, 200, {
            ok: true,
            queuePaused: ops.queuePaused,
            pausedAt: ops.pausedAt,
            pausedBy: ops.pausedBy,
            allowlistedTypes: Array.from(opsEngine.ALLOWLISTED_JOB_TYPES),
            allowlistedActions: Array.from(opsEngine.ALLOWLISTED_JOB_ACTIONS),
            jobs: ops.jobs,
          });
          return;
        }

        if (method === 'POST' && pathname === '/api/admin/jobs') {
          const { data } = await readRequestBody(req);
          const created = opsEngine.createAllowlistedJob(store, data || {}, 'owner');
          if (!created.ok) {
            sendJson(res, created.statusCode || 400, created);
            return;
          }
          await saveStore(storePath, store, env);
          sendJson(res, 201, created);
          return;
        }

        if (method === 'POST' && pathname === '/api/admin/jobs/queue-control') {
          const { data } = await readRequestBody(req);
          const paused = Boolean(data?.paused);
          const result = opsEngine.setQueuePaused(store, paused, data?.actor || 'owner', 'dashboard', data?.reason || '');
          await saveStore(storePath, store, env);
          sendJson(res, 200, result);
          return;
        }

        const adminJobActionMatch = pathname.match(/^\/api\/admin\/jobs\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)$/);
        if (method === 'POST' && adminJobActionMatch) {
          const [, jobId, action] = adminJobActionMatch;
          const result = opsEngine.controlAllowlistedJob(store, jobId, action, 'owner');
          if (!result.ok) {
            sendJson(res, result.statusCode || 400, result);
            return;
          }
          await saveStore(storePath, store, env);
          sendJson(res, 200, result);
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/reviews') {
          const ops = opsEngine.ensureOpsStore(store);
          sendJson(res, 200, { ok: true, total: ops.reviews.length, reviews: ops.reviews });
          return;
        }

        if (method === 'POST' && pathname === '/api/admin/reviews/run') {
          const { data } = await readRequestBody(req);
          const targetUrl = String(data?.url || '').trim();
          if (!targetUrl) {
            sendJson(res, 400, { ok: false, error: 'Missing required "url" field' });
            return;
          }
          const review = await opsEngine.runSiteReview({
            store,
            url: targetUrl,
            label: String(data?.label || ''),
            preferPython: Boolean(data?.preferPython),
            fetchImpl,
            actor: 'owner',
          });
          if (!review || !review.ok) {
            sendJson(res, 400, review || { ok: false, error: 'Review failed' });
            return;
          }
          await saveStore(storePath, store, env);
          sendJson(res, 200, review);
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/pc-status') {
          const allowLocal = queryParams.local === '1' || env.NODE_ENV !== 'production';
          const pc = await opsEngine.getPcStatus({ store, allowLocalProbe: allowLocal });
          if (pc && pc.capturedAt) {
            await saveStore(storePath, store, env);
          }
          sendJson(res, 200, pc);
          return;
        }

        if (method === 'POST' && pathname === '/api/admin/pc-status/heartbeat') {
          const { data } = await readRequestBody(req);
          if (!data || typeof data !== 'object' || data.privacyScope !== 'hardware_and_rivvak_jobs_only') {
            sendJson(res, 400, { ok: false, error: 'Invalid PC telemetry payload (must declare hardware_and_rivvak_jobs_only)' });
            return;
          }
          const ops = opsEngine.ensureOpsStore(store);
          ops.pcStatus = {
            source: 'rivvak_pc_agent',
            privacyScope: 'hardware_and_rivvak_jobs_only',
            host: data.host || {},
            cpu: data.cpu || {},
            ram: data.ram || {},
            disk: data.disk || {},
            gpu: data.gpu || { available: false, gpus: [] },
            rivvakJobs: Array.isArray(data.rivvakJobs) ? data.rivvakJobs.slice(0, 30) : [],
            rivvakJobCount: Number(data.rivvakJobCount || 0),
            dailyDaemon: data.dailyDaemon || {},
            capturedAt: data.capturedAt || new Date().toISOString(),
          };
          await saveStore(storePath, store, env);
          sendJson(res, 200, { ok: true, receivedAt: new Date().toISOString() });
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/google-performance') {
          const property = String(queryParams.property || 'rivvak.com').trim();
          const range = String(queryParams.range || '30d').trim();
          const refresh = queryParams.refresh === '1' || queryParams.refresh === 'true';
          const perf = await opsEngine.buildGooglePerformance({
            store,
            env,
            property,
            range,
            refresh,
            fetchImpl,
            cache: analyticsCache,
            fetchLiveGa4Overview,
            fetchLiveGscOverview,
          });
          sendJson(res, 200, perf);
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/approvals') {
          const ops = opsEngine.ensureOpsStore(store);
          sendJson(res, 200, { ok: true, approvals: ops.approvals, auditLog: ops.auditLog });
          return;
        }

        if (method === 'POST' && pathname === '/api/admin/approvals') {
          const { data } = await readRequestBody(req);
          const created = opsEngine.createApprovalRequest(store, data || {}, 'owner');
          await saveStore(storePath, store, env);
          sendJson(res, created.idempotent ? 200 : 201, created);
          return;
        }

        const adminApprovalDecideMatch = pathname.match(/^\/api\/admin\/approvals\/([a-zA-Z0-9_-]+)\/decide$/);
        if (method === 'POST' && adminApprovalDecideMatch) {
          const requestId = adminApprovalDecideMatch[1];
          const { data } = await readRequestBody(req);
          const result = opsEngine.decideApproval(store, requestId, data || {});
          if (!result.ok) {
            sendJson(res, result.statusCode || 400, result);
            return;
          }
          await saveStore(storePath, store, env);
          sendJson(res, 200, result);
          return;
        }

        if (method === 'POST' && pathname === '/api/admin/discord/command') {
          const { data } = await readRequestBody(req);
          const result = await opsEngine.executeDiscordOpsCommand({
            store,
            env,
            messageId: data?.messageId,
            authorId: data?.authorId,
            isVerifiedOwner: Boolean(data?.isVerifiedOwner),
            commandText: data?.commandText,
            fetchImpl,
          });
          if (!result.ok) {
            sendJson(res, result.statusCode || 403, result);
            return;
          }
          await saveStore(storePath, store, env);
          sendJson(res, 200, result);
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/shopify-finances') {
          const refresh = queryParams.refresh === '1' || queryParams.refresh === 'true';
          try {
            const report = await fetchLiveShopifyFinances({
              env,
              refresh,
              fetchImpl,
              cache: analyticsCache,
            });
            sendJson(res, 200, report);
          } catch (err) {
            const cfg = resolveShopifyConfig(env);
            sendJson(res, 502, {
              ok: false,
              connected: false,
              shopDomain: cfg.shopDomain,
              shopHandle: cfg.shopHandle,
              error: err.message || 'Shopify finances sync failed',
              summary: createZeroShopifySummary(),
              byMonth: {},
              orders: [],
              draftOrders: [],
              timestamp: new Date().toISOString(),
            });
          }
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/analytics-overview') {
          const range = ['7d', '30d', '90d'].includes(queryParams.range) ? queryParams.range : '30d';
          const clientFilter = String(queryParams.client || 'all').trim() || 'all';
          const refresh = queryParams.refresh === '1' || queryParams.refresh === 'true';
          const overview = await buildAnalyticsOverview({
            store,
            env,
            range,
            client: clientFilter,
            refresh,
            fetchImpl,
            cache: analyticsCache,
          });
          sendJson(res, 200, overview);
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/backup') {
          const backupJson = JSON.stringify(store, null, 2);
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': 'attachment; filename="rivvak-store-backup.json"',
            'Content-Length': Buffer.byteLength(backupJson),
          });
          res.end(backupJson);
          return;
        }

        if (method === 'POST' && pathname === '/api/admin/restore') {
          const { data } = await readRequestBody(req);
          const candidate =
            data && typeof data === 'object' && !Array.isArray(data) && data.clients !== undefined
              ? data
              : data?.store && typeof data.store === 'object' && !Array.isArray(data.store)
              ? data.store
              : null;

          if (
            !candidate ||
            !candidate.clients ||
            typeof candidate.clients !== 'object' ||
            Array.isArray(candidate.clients) ||
            !Object.values(candidate.clients).every((c) => c && typeof c === 'object' && !Array.isArray(c))
          ) {
            sendJson(res, 400, { ok: false, error: 'Invalid restore payload: clients object is required.' });
            return;
          }

          const restoredStore = normalizeStoreShape(JSON.parse(JSON.stringify(candidate)), env);
          await saveStore(storePath, restoredStore, env);
          sendJson(res, 200, {
            ok: true,
            restoredClients: Object.keys(restoredStore.clients).length,
            publicLeadsCount: Array.isArray(restoredStore.publicLeads) ? restoredStore.publicLeads.length : 0,
            updatedAt: restoredStore.updatedAt,
          });
          return;
        }

        const adminOnboardingMatch = pathname.match(/^\/api\/admin\/clients\/([a-z0-9-]+)\/onboarding(?:\/([a-z0-9-]+))?$/i);
        if (adminOnboardingMatch) {
          const slug = adminOnboardingMatch[1];
          const subAction = (adminOnboardingMatch[2] || '').toLowerCase();
          const client = store.clients[slug];
          if (!client) {
            sendJson(res, 404, { ok: false, error: `Client "${slug}" not found` });
            return;
          }
          client.onboarding = normalizeOnboarding(client.onboarding, client);

          if (method === 'PATCH' && subAction === '') {
            const { data } = await readRequestBody(req);
            client.onboarding = mergeOnboardingUpdates(client.onboarding, data, client);
            if (client.onboarding.shopifyInvoice.monthlyUsd > 0) {
              client.retainer = client.onboarding.shopifyInvoice.monthlyUsd;
            }
            await saveStore(storePath, store, env);
            sendJson(res, 200, {
              ok: true,
              slug,
              onboarding: client.onboarding,
              client: sanitizeClientForResponse(client),
            });
            return;
          }

          if (method === 'POST' && subAction === 'shopify-invoice') {
            const { data } = await readRequestBody(req);
            const ob = client.onboarding;
            const setupUsd =
              data.setupUsd !== undefined ? round2(Math.max(0, parseMoney(data.setupUsd))) : ob.shopifyInvoice.setupUsd;
            const monthlyUsd =
              data.monthlyUsd !== undefined
                ? round2(Math.max(0, parseMoney(data.monthlyUsd)))
                : ob.shopifyInvoice.monthlyUsd;
            const totalUsd =
              data.totalUsd !== undefined
                ? round2(Math.max(0, parseMoney(data.totalUsd)))
                : round2(setupUsd + monthlyUsd) || ob.shopifyInvoice.totalUsd;

            const invRes = await createShopifyDraftOrderInvoice(env, {
              business: client.business,
              owner: client.owner,
              email: data.email || client.email,
              phone: client.phone,
              slug,
              setupUsd,
              monthlyUsd,
              totalUsd,
              scopeSummary: data.scopeSummary || ob.agreement.scopeSummary,
              lineItems: Array.isArray(data.lineItems) ? data.lineItems : undefined,
              sendInvoiceEmail: Boolean(data.sendInvoiceEmail),
              dryRun: Boolean(data.dryRun),
              fetchImpl,
              cache: analyticsCache,
            });
            if (!invRes.ok) {
              sendJson(res, invRes.statusCode || 502, {
                ok: false,
                mode: invRes.mode || 'shopify_error',
                error: invRes.error || 'Failed to create Shopify Draft Order invoice',
              });
              return;
            }
            const nowIso = new Date().toISOString();
            client.onboarding = mergeOnboardingUpdates(
              ob,
              {
                setupUsd,
                monthlyUsd,
                totalUsd,
                shopifyInvoice: {
                  draftOrderId: invRes.draftOrderId ?? null,
                  orderId: invRes.orderId ?? null,
                  invoiceNumber: invRes.invoiceNumber || ob.shopifyInvoice.invoiceNumber,
                  invoiceUrl: invRes.invoiceUrl || ob.shopifyInvoice.invoiceUrl,
                  status: invRes.status || 'open',
                  mode: invRes.mode,
                  sentAt: invRes.sentAt || ob.shopifyInvoice.sentAt,
                  lastSyncedAt: nowIso,
                },
              },
              client
            );
            await saveStore(storePath, store, env);
            sendJson(res, 200, {
              ok: true,
              slug,
              shopifyInvoice: client.onboarding.shopifyInvoice,
              client: sanitizeClientForResponse(client),
            });
            return;
          }

          if (method === 'POST' && subAction === 'sync-payment') {
            const { data } = await readRequestBody(req);
            const inv = client.onboarding.shopifyInvoice;
            const syncRes = await fetchShopifyDraftOrderStatus(env, inv.draftOrderId, {
              dryRun: Boolean(data.dryRun),
              currentStatus: inv.status,
              invoiceUrl: inv.invoiceUrl,
              fetchImpl,
              cache: analyticsCache,
            });
            if (!syncRes.ok) {
              sendJson(res, syncRes.statusCode || 502, {
                ok: false,
                mode: syncRes.mode || 'shopify_error',
                error: syncRes.error || 'Failed to sync Shopify Draft Order status',
              });
              return;
            }
            const nowIso = new Date().toISOString();
            inv.lastSyncedAt = nowIso;
            inv.mode = syncRes.mode;
            if (syncRes.invoiceUrl) inv.invoiceUrl = syncRes.invoiceUrl;
            if (syncRes.invoiceNumber) inv.invoiceNumber = syncRes.invoiceNumber;
            if (syncRes.paid || syncRes.status === 'paid' || syncRes.rawStatus === 'completed' || syncRes.orderId) {
              inv.status = 'paid';
              if (syncRes.orderId) inv.orderId = syncRes.orderId;
              inv.paidAt = inv.paidAt || syncRes.completedAt || nowIso;
              markOnboardingMilestoneDone(
                client.onboarding,
                { id: 'ms_p1_invoice', titlePattern: /shopify\s*invoice/i },
                nowIso
              );
            } else if (syncRes.status && VALID_INVOICE_STATUSES.has(syncRes.status)) {
              inv.status = syncRes.status;
            }
            await saveStore(storePath, store, env);
            sendJson(res, 200, {
              ok: true,
              slug,
              syncResult: syncRes,
              shopifyInvoice: client.onboarding.shopifyInvoice,
              client: sanitizeClientForResponse(client),
            });
            return;
          }

          if (method === 'POST' && subAction === 'send-welcome') {
            const { data } = await readRequestBody(req);
            if (data.headline !== undefined || data.introNote !== undefined) {
              client.onboarding = mergeOnboardingUpdates(
                client.onboarding,
                {
                  welcome: {
                    ...(data.headline !== undefined ? { headline: String(data.headline).trim() } : {}),
                    ...(data.introNote !== undefined ? { introNote: String(data.introNote).trim() } : {}),
                  },
                },
                client
              );
            }
            const targetEmail = String(data.to || client.email || '').trim();
            if (!targetEmail) {
              sendJson(res, 400, { ok: false, error: 'Client email is required to send welcome email' });
              return;
            }
            const { portalUrl, portalMagicUrl } = buildClientPortalUrls(slug, client.accessCode);
            const mailPayload = buildFirstHourWelcomeEmail({
              client,
              portalUrl: client.onboarding.portalUrl || portalUrl,
              portalMagicUrl,
            });
            const welcomeEmail = await dispatchOnboardingEmail(
              {
                to: targetEmail,
                ...mailPayload,
                dryRun: Boolean(data.dryRun),
              },
              { env, fetchImpl, smtpSendImpl }
            );
            if (!welcomeEmail.ok) {
              sendJson(res, welcomeEmail.statusCode || 502, {
                ok: false,
                mode: welcomeEmail.mode || 'email_error',
                error: welcomeEmail.error || 'Failed to send welcome email',
                welcomeEmail,
              });
              return;
            }
            const nowIso = new Date().toISOString();
            client.onboarding.welcome.sentAt = nowIso;
            client.onboarding.welcome.lastEmailMode = welcomeEmail.mode;
            if (client.onboarding.agreement.status === 'draft') {
              client.onboarding.agreement.status = 'sent';
            }
            await saveStore(storePath, store, env);
            sendJson(res, 200, {
              ok: true,
              slug,
              portalMagicUrl,
              portalUrl: client.onboarding.portalUrl || portalUrl,
              welcomeEmail,
              client: sanitizeClientForResponse(client),
            });
            return;
          }
        }

        const adminClientMatch = pathname.match(/^\/api\/admin\/clients\/([a-z0-9-]+)$/i);
        if (adminClientMatch) {
          const slug = adminClientMatch[1];
          if (method === 'DELETE') {
            if (!store.clients[slug]) {
              sendJson(res, 404, { error: 'Client not found' });
              return;
            }
            delete store.clients[slug];
            await saveStore(storePath, store, env);
            sendJson(res, 200, { ok: true, deleted: slug });
            return;
          }
          if (method === 'PUT') {
            if (!store.clients[slug]) {
              sendJson(res, 404, { error: 'Client not found' });
              return;
            }
            const { data } = await readRequestBody(req);
            const preservedStripe = mergePreservedStripeConfig(store.clients[slug].stripeConfig, data.stripeConfig);
            const updatedClient = {
              ...store.clients[slug],
              ...data,
              slug,
              ...(preservedStripe ? { stripeConfig: preservedStripe } : {}),
            };
            updatedClient.onboarding = data.onboarding
              ? mergeOnboardingUpdates(store.clients[slug].onboarding, data.onboarding, updatedClient)
              : normalizeOnboarding(store.clients[slug].onboarding, updatedClient);
            store.clients[slug] = updatedClient;
            await saveStore(storePath, store, env);
            sendJson(res, 200, { ok: true, slug, client: sanitizeClientForResponse(store.clients[slug]) });
            return;
          }
        }

        sendJson(res, 404, { error: 'Admin endpoint not found' });
        return;
      }

      // Client-scoped routes: /api/client/:slug(/*)
      const clientMatch = pathname.match(/^\/api\/client\/([a-z0-9-]+)(?:\/(.*))?$/i);
      if (clientMatch) {
        const slug = clientMatch[1];
        const subRoute = clientMatch[2] || '';

        if (auth.role === 'client' && auth.clientSlug !== slug) {
          sendJson(res, 403, { error: 'Forbidden', message: 'Cross-tenant access denied.' });
          return;
        }

        const client = store.clients[slug];
        if (!client) {
          sendJson(res, 404, { error: `Client "${slug}" not found` });
          return;
        }

        if (method === 'GET' && (subRoute === '' || subRoute === 'sync')) {
          client.onboarding = normalizeOnboarding(client.onboarding, client);
          sendJson(res, 200, { ok: true, slug, role: auth.role, client: sanitizeClientForResponse(client), updatedAt: store.updatedAt });
          return;
        }

        if (method === 'PUT' && (subRoute === '' || subRoute === 'sync')) {
          const { data } = await readRequestBody(req);
          const incoming = data.client && typeof data.client === 'object' ? data.client : data;
          const preservedCode = client.accessCode;
          const preservedStripe = mergePreservedStripeConfig(client.stripeConfig, incoming.stripeConfig);
          const mergedClient = {
            ...client,
            ...incoming,
            slug,
            accessCode: auth.role === 'admin' && incoming.accessCode ? incoming.accessCode : preservedCode,
            ...(preservedStripe ? { stripeConfig: preservedStripe } : {}),
          };
          if (auth.role === 'admin' && incoming.onboarding && typeof incoming.onboarding === 'object') {
            mergedClient.onboarding = mergeOnboardingUpdates(client.onboarding, incoming.onboarding, mergedClient);
          } else {
            mergedClient.onboarding = normalizeOnboarding(client.onboarding, mergedClient);
          }
          store.clients[slug] = mergedClient;
          await saveStore(storePath, store, env);
          sendJson(res, 200, { ok: true, slug, client: sanitizeClientForResponse(store.clients[slug]), updatedAt: store.updatedAt });
          return;
        }

        if (method === 'POST' && subRoute === 'stripe-config') {
          const { data } = await readRequestBody(req);
          const pub = String(data.publishableKey || '').trim();
          const sec = String(data.secretKey || '').trim();
          const wh = String(data.webhookSecret || '').trim();
          const payLink = String(data.paymentLink || '').trim();
          const clearSecrets = data.clearSecrets === true;

          if (pub && !pub.startsWith('pk_')) {
            sendJson(res, 400, { ok: false, error: 'Publishable key must start with pk_' });
            return;
          }
          if (sec && !sec.startsWith('sk_') && !sec.startsWith('rk_')) {
            sendJson(res, 400, { ok: false, error: 'Secret key must start with sk_ or rk_' });
            return;
          }
          if (wh && !wh.startsWith('whsec_')) {
            sendJson(res, 400, { ok: false, error: 'Webhook signing secret must start with whsec_' });
            return;
          }
          if (payLink && !/^https:\/\/[a-z0-9.-]+/i.test(payLink)) {
            sendJson(res, 400, { ok: false, error: 'Payment Link must be a valid https:// URL' });
            return;
          }

          const prev = client.stripeConfig && typeof client.stripeConfig === 'object' ? client.stripeConfig : {};
          client.stripeConfig = {
            publishableKey: data.publishableKey !== undefined ? pub : String(prev.publishableKey || ''),
            paymentLink: data.paymentLink !== undefined ? payLink : String(prev.paymentLink || ''),
            secretKey: clearSecrets ? '' : (sec || prev.secretKey || ''),
            webhookSecret: clearSecrets ? '' : (wh || prev.webhookSecret || ''),
            updatedAt: new Date().toISOString(),
          };
          await saveStore(storePath, store, env);
          sendJson(res, 200, {
            ok: true,
            slug,
            stripeConfig: sanitizeStripeConfig(client.stripeConfig),
          });
          return;
        }

        if (method === 'POST' && subRoute === 'import-csv') {
          const { data } = await readRequestBody(req);
          const kind = data.kind || 'contacts';
          let rawRows = [];
          if (Array.isArray(data)) {
            rawRows = data;
          } else if (Array.isArray(data.rows)) {
            rawRows = data.rows;
          } else if (Array.isArray(data.records)) {
            rawRows = data.records;
          } else if (typeof data.csvText === 'string') {
            rawRows = parseCsv(data.csvText);
          } else {
            sendJson(res, 400, { error: 'Provide csvText or rows array' });
            return;
          }

          const summary = importPushPressRecords(client, kind, rawRows);
          await saveStore(storePath, store, env);
          sendJson(res, 200, { ok: true, slug, ...summary });
          return;
        }

        if (method === 'POST' && subRoute === 'send-sms') {
          const { data } = await readRequestBody(req);
          if (!data.to || !data.body) {
            sendJson(res, 400, { error: 'Fields "to" and "body" are required' });
            return;
          }
          const out = await dispatchChannelMessage(client, store, 'SMS', data, { env, fetchImpl });
          await saveStore(storePath, store, env);
          sendJson(res, out.statusCode, out.result);
          return;
        }

        if (method === 'POST' && subRoute === 'send-email') {
          const { data } = await readRequestBody(req);
          if (!data.to || !data.body) {
            sendJson(res, 400, { error: 'Fields "to" and "body" are required' });
            return;
          }
          const out = await dispatchChannelMessage(client, store, 'Email', data, { env, fetchImpl, smtpSendImpl });
          await saveStore(storePath, store, env);
          sendJson(res, out.statusCode, out.result);
          return;
        }

        if (method === 'POST' && subRoute === 'send-ig-dm') {
          const { data } = await readRequestBody(req);
          const recipientId = data.recipientId || data.to;
          if (!recipientId || !data.body) {
            sendJson(res, 400, { error: 'Fields "recipientId" and "body" are required' });
            return;
          }
          const out = await dispatchChannelMessage(
            client,
            store,
            'Instagram DM',
            { ...data, recipientId },
            { env, fetchImpl }
          );
          await saveStore(storePath, store, env);
          sendJson(res, out.statusCode, out.result);
          return;
        }

        if (method === 'POST' && subRoute === 'trigger-workflow') {
          const { data } = await readRequestBody(req);
          const workflows = Array.isArray(client.workflows) ? client.workflows : [];
          const workflow =
            workflows.find((w) => w.id === data.workflowId || normText(w.name) === normText(data.workflowId)) || null;
          if (data.workflowId && !workflow && !data.payload?.message) {
            sendJson(res, 404, { error: `Workflow "${data.workflowId}" not found` });
            return;
          }
          const contact = data.contactId
            ? (client.contacts || []).find((c) => c.id === data.contactId)
            : data.contact || null;

          const logEntry = await executeWorkflow(
            client,
            store,
            { workflow, contact, payload: data.payload || data, webhookUrl: data.webhookUrl },
            { env, fetchImpl, smtpSendImpl }
          );
          await saveStore(storePath, store, env);
          sendJson(res, 200, {
            ok: true,
            slug,
            mode: logEntry.mode,
            missingEnv: logEntry.missingEnv,
            executionLog: logEntry,
            workflowRunCount: workflow ? workflow.runCount : null,
          });
          return;
        }

        if (method === 'POST' && subRoute === 'scheduler/tick') {
          const { data } = await readRequestBody(req);
          const tickRes = await runSchedulerTick(slug, {
            store,
            storePath,
            now: data.now,
            env,
            fetchImpl,
            smtpSendImpl,
          });
          if (tickRes.processedCount > 0) await saveStore(storePath, store, env);
          sendJson(res, 200, tickRes);
          return;
        }

        if (method === 'POST' && subRoute === 'sync-meta-ads') {
          const missingEnv = ['META_ACCESS_TOKEN', 'META_AD_ACCOUNT_ID'].filter((k) => !env[k]);
          if (missingEnv.length > 0) {
            sendJson(res, 200, {
              ok: true,
              mode: 'dry_run_queued',
              missingEnv,
              campaigns: client.campaigns || [],
            });
            return;
          }
          const acct = env.META_AD_ACCOUNT_ID.startsWith('act_')
            ? env.META_AD_ACCOUNT_ID
            : `act_${env.META_AD_ACCOUNT_ID}`;
          const resp = await fetchImpl(
            `https://graph.facebook.com/v21.0/${encodeURIComponent(acct)}/campaigns?fields=name,status,objective`,
            { headers: { Authorization: `Bearer ${env.META_ACCESS_TOKEN}` } }
          );
          const metaJson = await resp.json().catch(() => ({}));
          if (!resp.ok) {
            sendJson(res, 502, { ok: false, mode: 'meta_error', error: metaJson.error?.message || 'Meta Ads sync error' });
            return;
          }
          sendJson(res, 200, { ok: true, mode: 'live_meta', remoteCampaigns: metaJson.data || [], campaigns: client.campaigns });
          return;
        }

        if (method === 'POST' && subRoute === 'onboarding/sign-agreement') {
          const { data } = await readRequestBody(req);
          const signerName = String(data.signerName || '').trim();
          if (!signerName || data.accepted !== true) {
            sendJson(res, 400, {
              ok: false,
              error: 'Non-empty signerName and accepted === true are required to sign the agreement.',
            });
            return;
          }

          client.onboarding = normalizeOnboarding(client.onboarding, client);
          const ob = client.onboarding;
          const signedAt = new Date().toISOString();
          const signerTitle = String(data.signerTitle || ob.agreement.signerTitle || '').trim();
          const signerEmail = String(data.signerEmail || ob.agreement.signerEmail || client.email || '').trim();
          const signerIp = getClientIp(req);
          const userAgent = String(req.headers['user-agent'] || '').slice(0, 300);

          const canonicalAgreement = JSON.stringify({
            agreementId: ob.agreement.agreementId,
            version: ob.agreement.version,
            slug,
            business: client.business,
            scopeSummary: ob.agreement.scopeSummary,
            deliverables: ob.agreement.deliverables,
            timelineText: ob.agreement.timelineText,
            paymentTerms: ob.agreement.paymentTerms,
            ownershipClause: ob.agreement.ownershipClause,
            setupUsd: ob.shopifyInvoice.setupUsd,
            monthlyUsd: ob.shopifyInvoice.monthlyUsd,
            totalUsd: ob.shopifyInvoice.totalUsd,
            signedAt,
            signerName,
            signerTitle,
            signerEmail,
          });
          const agreementHash = crypto.createHash('sha256').update(canonicalAgreement).digest('hex');

          ob.agreement = {
            ...ob.agreement,
            status: 'signed',
            signerName,
            signerTitle,
            signerEmail,
            signedAt,
            signerIp,
            userAgent,
            agreementHash,
          };

          markOnboardingMilestoneDone(
            ob,
            { id: 'ms_p1_agreement', titlePattern: /agreement/i },
            signedAt
          );

          const recipient = signerEmail || client.email || OFFICIAL_SUPPORT_EMAIL;
          const confirmSubject = stripFancyDashes(
            `Signed Client Agreement Confirmed: ${client.business} (${ob.agreement.agreementId})`
          );
          const confirmText = stripFancyDashes(
            [
              `Hi ${signerName},`,
              '',
              `Your Client Agreement for ${client.business} is electronically signed and verified.`,
              `Agreement ID: ${ob.agreement.agreementId}`,
              `Signer: ${signerName}${signerTitle ? ` (${signerTitle})` : ''}`,
              `Signed At: ${signedAt}`,
              `SHA-256 Fingerprint: ${agreementHash}`,
              `Project HQ Portal: ${ob.portalUrl}`,
              '',
              `Questions? Reach Rivvak Media at ${OFFICIAL_SUPPORT_EMAIL} or ${OFFICIAL_SUPPORT_PHONE}.`,
            ].join('\n')
          );

          const emailConfirmation = await dispatchOnboardingEmail(
            {
              to: recipient,
              subject: confirmSubject,
              text: confirmText,
              dryRun: Boolean(data.dryRun),
            },
            { env, fetchImpl, smtpSendImpl }
          );

          await saveStore(storePath, store, env);
          sendJson(res, 200, {
            ok: true,
            slug,
            agreement: ob.agreement,
            emailConfirmation,
            client: sanitizeClientForResponse(client),
          });
          return;
        }

        if (method === 'POST' && subRoute === 'onboarding/schedule-call') {
          const { data } = await readRequestBody(req);
          const rawIso = String(data.scheduledIso || '').trim();
          const parsedMs = rawIso ? Date.parse(rawIso) : NaN;
          if (!rawIso || !Number.isFinite(parsedMs)) {
            sendJson(res, 400, { ok: false, error: 'A valid scheduledIso datetime is required.' });
            return;
          }
          const platform = data.platform ? String(data.platform).trim() : 'Google Meet';
          if (!VALID_CALL_PLATFORMS.has(platform)) {
            sendJson(res, 400, {
              ok: false,
              error: 'Invalid platform. Allowed values: Google Meet, Zoom, Phone Call',
            });
            return;
          }

          client.onboarding = normalizeOnboarding(client.onboarding, client);
          const ob = client.onboarding;
          const bookedAt = new Date().toISOString();
          const normalizedIso = new Date(parsedMs).toISOString();
          const timezone = String(data.timezone || ob.strategyCall.timezone || 'America/New_York').trim();
          const durationMin = Number(data.durationMin || ob.strategyCall.durationMin || 30) || 30;
          const notes = String(data.notes ?? '').trim().slice(0, 2000);
          const meetingUrl = String(data.meetingUrl || ob.strategyCall.meetingUrl || '').trim();

          ob.strategyCall = {
            ...ob.strategyCall,
            status: 'scheduled',
            scheduledIso: normalizedIso,
            timezone,
            durationMin,
            platform,
            meetingUrl,
            notes,
            bookedAt,
          };

          if (!Array.isArray(client.bookings)) client.bookings = [];
          const bookingEntry = {
            id: `bk_call_${crypto.randomUUID().slice(0, 8)}`,
            leadName: String(data.contactName || client.owner || client.business || slug).trim(),
            phone: String(data.phone || client.phone || '').trim(),
            email: String(data.email || client.email || '').trim(),
            sessionType: `Kickoff Strategy Call (${platform})`,
            staff: 'Rivvak Media Strategy Team',
            scheduledAt: normalizedIso,
            status: 'Confirmed',
            notes: notes || `${platform} (${timezone})`,
          };
          client.bookings.push(bookingEntry);

          markOnboardingMilestoneDone(
            ob,
            { id: 'ms_p1_call', titlePattern: /strategy\s*call/i },
            bookedAt
          );

          const recipient = String(data.email || client.email || OFFICIAL_SUPPORT_EMAIL).trim();
          const confirmSubject = stripFancyDashes(`Kickoff Strategy Call Scheduled: ${client.business}`);
          const confirmText = stripFancyDashes(
            [
              `Hi ${client.owner || client.business || 'there'},`,
              '',
              `Your 30 minute Kickoff Strategy Call with Rivvak Media is confirmed.`,
              `Date & Time: ${normalizedIso} (${timezone})`,
              `Platform: ${platform}`,
              ...(meetingUrl ? [`Meeting Link: ${meetingUrl}`] : []),
              ...(notes ? [`Notes: ${notes}`] : []),
              `Project HQ Portal: ${ob.portalUrl}`,
              '',
              `Support: ${OFFICIAL_SUPPORT_EMAIL} | ${OFFICIAL_SUPPORT_PHONE}`,
            ].join('\n')
          );

          const emailConfirmation = await dispatchOnboardingEmail(
            {
              to: recipient,
              subject: confirmSubject,
              text: confirmText,
              dryRun: Boolean(data.dryRun),
            },
            { env, fetchImpl, smtpSendImpl }
          );

          await saveStore(storePath, store, env);
          sendJson(res, 200, {
            ok: true,
            slug,
            strategyCall: ob.strategyCall,
            booking: bookingEntry,
            emailConfirmation,
            client: sanitizeClientForResponse(client),
          });
          return;
        }

        if (method === 'POST' && subRoute === 'onboarding/assets') {
          const { data } = await readRequestBody(req);
          client.onboarding = normalizeOnboarding(client.onboarding, client);
          const ob = client.onboarding;
          const nowIso = new Date().toISOString();

          const rawUrl = String(data.url || '').trim();
          const rawLabel = String(data.label || data.title || '').trim();
          const rawCategory = String(data.category || 'asset').trim().toLowerCase();
          const rawNote = String(data.note ?? data.text ?? data.clientNote ?? '').trim().slice(0, 2000);

          if (rawUrl && !/^(https?:\/\/|\/)/i.test(rawUrl)) {
            sendJson(res, 400, { ok: false, error: 'Deliverable URL must start with https://, http://, or /' });
            return;
          }
          if (!rawUrl && !rawNote) {
            sendJson(res, 400, { ok: false, error: 'Provide a deliverable url/label or a project note.' });
            return;
          }

          if (rawUrl) {
            const category = VALID_DELIVERABLE_CATEGORIES.has(rawCategory) ? rawCategory : 'asset';
            ob.deliverables.push({
              id: `del_${crypto.randomUUID().slice(0, 8)}`,
              label: rawLabel || rawUrl,
              url: rawUrl,
              category,
              addedBy: auth.role === 'admin' ? (data.addedBy === 'client' ? 'client' : 'agency') : 'client',
              addedAt: nowIso,
            });
            const assetRow = ob.milestones.find(
              (m) => m.id === 'ms_p1_assets' || /brand\s*assets/i.test(String(m.title || ''))
            );
            if (assetRow && assetRow.discovery === 'Waiting') {
              assetRow.discovery = 'In Progress';
              assetRow.updatedAt = nowIso;
            }
          }

          if (rawNote) {
            ob.clientNotes.push({
              id: `note_${crypto.randomUUID().slice(0, 8)}`,
              author: String(
                data.author || (auth.role === 'admin' ? 'Rivvak Media' : client.owner || client.business || 'Client')
              ).trim(),
              text: rawNote,
              createdAt: nowIso,
            });
          }

          await saveStore(storePath, store, env);
          sendJson(res, 200, {
            ok: true,
            slug,
            deliverables: ob.deliverables,
            clientNotes: ob.clientNotes,
            client: sanitizeClientForResponse(client),
          });
          return;
        }

        sendJson(res, 404, { error: 'Client endpoint not found' });
        return;
      }

      sendJson(res, 404, { error: 'Route not found' });
    } catch (err) {
      const status = err.statusCode || 500;
      sendJson(res, status, { error: err.message || 'Internal Server Error' });
    }
  });

  server._rivvakContext = { storePath, env, fetchImpl };
  return server;
}

/**
 * Start the HTTP server and optional 24/7 scheduler interval cleanly.
 * @param {object} options
 * @returns {Promise<{ server: http.Server, port: number, url: string, dataDir: string, storePath: string, close: Function, stop: Function, runSchedulerTick: Function }>}
 */
async function startServer(options = {}) {
  if (options.loadEnv !== false) {
    loadDotEnv(options.envPath);
  }
  const env = options.env || process.env;
  const port = options.port !== undefined ? Number(options.port) : Number(env.PORT || 8787);
  const host = options.host || env.HOST || '127.0.0.1';
  const server = createServer(options);
  const { storePath, fetchImpl } = server._rivvakContext;

  const dbUrl = getDatabaseUrl(env);
  if (dbUrl) {
    try {
      await ensurePostgresTableInitialized(dbUrl);
    } catch (err) {
      console.error(`[rivvak-automation-backend] PostgreSQL initialization warning: ${err.message}`);
    }
  }

  const enableInterval = options.enableScheduler !== false;
  const intervalMs = Number(options.schedulerIntervalMs || env.SCHEDULER_INTERVAL_MS || 60000);
  let timer = null;

  if (enableInterval && intervalMs > 0) {
    timer = setInterval(() => {
      runSchedulerTick(null, { storePath, env, fetchImpl }).catch(() => {});
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  const stop = () =>
    new Promise((resolve) => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
      server.close(() => resolve());
    });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      const boundHost = host === '0.0.0.0' ? '127.0.0.1' : host;
      resolve({
        server,
        port: boundPort,
        url: `http://${boundHost}:${boundPort}`,
        dataDir: path.dirname(storePath),
        storePath,
        stop,
        close: stop,
        runSchedulerTick: (slug, tickOpts = {}) =>
          runSchedulerTick(slug, { storePath, env, fetchImpl, ...tickOpts }),
      });
    });
  });
}

if (require.main === module) {
  loadDotEnv();
  const host = process.env.HOST || '0.0.0.0';
  startServer({ host }).then((instance) => {
    console.log(
      `[rivvak-automation-backend] Listening on ${instance.url} (store: ${instance.storePath}, version: ${SERVICE_VERSION})`
    );
    let shuttingDown = false;
    const shutdown = (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`[rivvak-automation-backend] Received ${signal}, shutting down gracefully...`);
      const forceTimer = setTimeout(() => process.exit(1), 5000);
      if (typeof forceTimer.unref === 'function') forceTimer.unref();
      instance
        .stop()
        .then(() => {
          clearTimeout(forceTimer);
          process.exit(0);
        })
        .catch(() => process.exit(1));
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  });
}

module.exports = {
  createServer,
  startServer,
  runSchedulerTick,
  parseCsv,
  createDefaultStore,
  loadStore,
  saveStore,
  resolveStorePath,
  sendSmtpEmail,
  verifySmtpAuth,
  fetchImapInboxSummary,
  verifyStripeSignature,
  safeEqualToken,
  buildIntegrationsStatus,
  aggregateShopifyFinances,
  fetchLiveShopifyFinances,
  createShopifyDraftOrderInvoice,
  fetchShopifyDraftOrderStatus,
  createDefaultOnboarding,
  normalizeOnboarding,
  mergeOnboardingUpdates,
  recordAnalyticsEvent,
  aggregateFirstPartyAnalytics,
  buildAnalyticsOverview,
  loadDotEnv,
  parseDotEnvFile,
  executeNeonSql,
  ensurePostgresTableInitialized,
  isDatabaseConfigured,
  getDatabaseUrl,
};
