/**
 * Read-only diagnostic. For every agent (or one agent, by email/phone),
 * finds everyone who used their referral code and is NOT currently counted
 * as a driver (no Driver doc on that exact User _id), then checks whether a
 * Driver exists under a DIFFERENT User document sharing the same phone
 * number (accounting for the legacy digit-only phone formats this codebase
 * already has to handle everywhere else — see backend/src/utils/phone.js).
 *
 * This does not write anything. It exists to tell us which of two things is
 * true for the "invited person shows as Passenger but is actually a driver"
 * reports coming from the agent console:
 *
 *   1. They genuinely have no Driver record anywhere (haven't completed
 *      driver onboarding in the app at all) — no code bug, an operational
 *      gap. The fix is registering them as a driver (the agent console's
 *      existing "Register a driver" screen already does this correctly).
 *
 *   2. A Driver record for the same real person exists under a SEPARATE
 *      User document with a differently-formatted phone number (common for
 *      referrals made before this app's phone normalizer existed) — a real
 *      data-linking bug, fixable by matching on phone instead of exact
 *      User _id.
 *
 *   cd backend && node scripts/checkInvitesForHiddenDrivers.js [email-or-phone]
 */
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import Agent from '../src/models/Agent.js';
import User from '../src/models/User.js';
import Driver from '../src/models/Driver.js';
import { loadInvitedUsersForAgent } from '../src/services/agentReferralService.js';
import { findUserByIdentifier } from '../src/utils/loginIdentifier.js';
import { phoneVariants } from '../src/utils/phone.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
dotenv.config({ path: join(__dirname, '../.env') });

async function checkAgent(agent) {
  await agent.populate('user', 'name phone email referralCode');
  const label = agent.name || agent.user?.name || agent._id.toString();
  const invites = await loadInvitedUsersForAgent(agent, { limit: 500 });
  const nonDrivers = invites.filter((i) => !i.is_driver);

  console.log(`\n=== ${label} (${agent.user?.phone || agent.user?.email || agent._id}) ===`);
  console.log(`${invites.length} invited, ${invites.length - nonDrivers.length} already counted as drivers, ${nonDrivers.length} showing as Passenger`);

  if (!nonDrivers.length) return;

  for (const invite of nonDrivers) {
    if (!invite.phone) {
      console.log(`  - ${invite.name || invite.user_id} (${invite.email || 'no phone, no email'}): no phone on file, cannot cross-check`);
      continue;
    }
    const variants = phoneVariants(invite.phone);
    const matchingUsers = await User.find({
      phone: { $in: variants },
      _id: { $ne: invite.user_id },
    }).select('_id name phone').lean();

    if (!matchingUsers.length) {
      console.log(`  - ${invite.name || invite.phone}: no other account with this phone — genuinely not a driver yet`);
      continue;
    }

    const matchingUserIds = matchingUsers.map((u) => u._id);
    const driverDocs = await Driver.find({ user: { $in: matchingUserIds } })
      .select('user verificationStatus totalRides')
      .lean();

    if (driverDocs.length) {
      console.log(`  - ${invite.name || invite.phone}: ⚠ DRIVER FOUND under a separate account`);
      for (const d of driverDocs) {
        const u = matchingUsers.find((mu) => String(mu._id) === String(d.user));
        console.log(
          `      driver user_id=${d.user} phone=${u?.phone} status=${d.verificationStatus} rides=${d.totalRides || 0}` +
          ` (invite's own user_id=${invite.user_id}, phone=${invite.phone})`
        );
      }
    } else {
      console.log(`  - ${invite.name || invite.phone}: duplicate User account found (${matchingUsers.map((u) => u.phone).join(', ')}) but no Driver doc on it either`);
    }
  }
}

const run = async () => {
  const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI || 'mongodb://localhost:27017/keke';
  await mongoose.connect(mongoUri);

  const target = process.argv[2];
  let agents;
  if (target) {
    const { user } = await findUserByIdentifier(User, target);
    if (!user) {
      console.error('No user found for', target);
      process.exit(1);
    }
    const agent = await Agent.findOne({ user: user._id });
    if (!agent) {
      console.error('That account is not an agent');
      process.exit(1);
    }
    agents = [agent];
  } else {
    agents = await Agent.find({ status: 'active' });
  }

  for (const agent of agents) {
    await checkAgent(agent);
  }

  console.log('\nDone. Nothing was changed.');
  process.exit(0);
};

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
