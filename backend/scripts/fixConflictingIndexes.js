/**
 * Replaces two indexes that production has in the wrong form, because the schema used to declare each of them twice:
 *   payments.reference_1           should be unique (one record per Paystack reference)
 *   blacklistedtokens.expiresAt_1  should expire documents (the collection only ever grows without it)
 *
 *   node scripts/fixConflictingIndexes.js            report only, changes nothing
 *   node scripts/fixConflictingIndexes.js --apply    drop and recreate the wrong ones
 *
 * Take a backup first. Refuses to touch payments while duplicate references exist; resolve those by hand.
 */
import '../src/config/env.js';
import mongoose from 'mongoose';
import BlacklistedToken from '../src/models/BlacklistedToken.js';
import Payment from '../src/models/Payment.js';

const apply = process.argv.includes('--apply');

await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
console.log(`Database: ${mongoose.connection.name} (${apply ? 'APPLY' : 'report only'})`);

async function fix(collection, key, options, isRight) {
  const name = `${key}_1`;
  const current = (await collection.indexes().catch(() => [])).find((i) => i.name === name);
  if (current && isRight(current)) return console.log(`${collection.collectionName}.${name}: already correct`);
  console.log(`${collection.collectionName}.${name}: ${current ? 'wrong options' : 'missing'}`);
  if (!apply) return;
  if (current) await collection.dropIndex(name);
  await collection.createIndex({ [key]: 1 }, { name, ...options });
  console.log(`${collection.collectionName}.${name}: recreated`);
}

try {
  const duplicates = await Payment.collection
    .aggregate([
      { $match: { reference: { $exists: true } } },
      { $group: { _id: '$reference', count: { $sum: 1 }, ids: { $push: '$_id' } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 50 },
    ])
    .toArray();
  if (duplicates.length) {
    console.log(`payments: ${duplicates.length} duplicated reference(s); fix these first:`);
    duplicates.forEach((d) => console.log(`  ${d._id}: ${d.ids.join(', ')}`));
    process.exitCode = 1;
  } else {
    await fix(Payment.collection, 'reference', { unique: true, sparse: true }, (i) => i.unique && i.sparse);
  }
  await fix(BlacklistedToken.collection, 'expiresAt', { expireAfterSeconds: 0 }, (i) => i.expireAfterSeconds === 0);
} finally {
  await mongoose.disconnect();
}
