const crypto = require('crypto');
const {
  ComputeBudgetProgram,
  Connection,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} = require('@solana/web3.js');
const {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  ACCOUNT_SIZE,
  TOKEN_2022_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} = require('@solana/spl-token');
const economyStore = require('../stores/economyStore');
const shopPaymentStore = require('../stores/shopPaymentStore');
const referralStore = require('../stores/referralStore');
const solanaRpc = require('./solanaRpc');
const skrToken = require('./skrToken');
const playToken = require('./playToken');
const tokenPricing = require('./shopTokenPricing');
const competitionConfig = require('./competitionConfig');
const competitionStore = require('../stores/competitionStore');
const seasonStore = require('../stores/seasonStore');
const ledgerStore = require('../stores/ledgerStore');
const { attributeTransfer } = require('./cherryAttribution');
const { matchesApprovedTransaction } = require('./quotedTransaction');

const solanaNetwork = require('../config/solanaNetwork');
const NETWORK = solanaNetwork.network();
const TOKEN_MINT = 'Hxs5gXuPHv3Jhm7PYQv9iFMQp5ZYL2Fk6bgWdvQz15bz';
const TREASURY = '6wQz66BgRsX6DVHAD3PDCXjKVpe3LLrj3FGiQwCSZV7F';
const PUBLIC_RPC_URL = solanaNetwork.publicRpcUrl();
const TOKEN_DECIMALS = 6;
const QUOTE_TTL_MS = 2 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 60 * 1000;
const MEMO_PREFIX = 'BATC-SHOP-V1:';
const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');

function getConfig() {
  const treasuryValue = String(
    process.env.BATTLECITY_SHOP_TREASURY_ADDRESS
      || TREASURY,
  ).trim();
  const tokenMintValue = String(
    process.env.BATTLECITY_SHOP_TOKEN_MINT
      || TOKEN_MINT,
  ).trim();
  const quoteSecret = String(
    process.env.BATTLECITY_SHOP_QUOTE_SECRET
      || '',
  );
  const rpcUrl = String(
    process.env.BATTLECITY_SHOP_SOLANA_RPC_URL
      || PUBLIC_RPC_URL,
  );

  let treasury = null;
  let tokenMint = null;
  try {
    treasury = new PublicKey(treasuryValue);
    tokenMint = new PublicKey(tokenMintValue);
  } catch {
    // Configuration validation below returns a stable error.
  }
  solanaNetwork.assertRpcUrl(rpcUrl);
  return { quoteSecret, rpcUrl, treasury, tokenMint };
}

function assertConfigured(config) {
  if (config.quoteSecret.length < 32
    || config.treasury?.toBase58() !== TREASURY
    || config.tokenMint?.toBase58() !== TOKEN_MINT) {
    throw new Error('Mainnet shop payments are not configured.');
  }
}

function paymentToken(currency, config) {
  if (currency === 'skr') return skrToken.requireConfig();
  if (currency === 'play') return playToken.requireConfig();
  return { mint: config.tokenMint.toBase58(), programId: TOKEN_2022_PROGRAM_ID.toBase58(), decimals: TOKEN_DECIMALS };
}

async function createQuote(player, input) {
  const config = getConfig();
  assertConfigured(config);
  const itemId = String(input?.itemId || '');
  const currency = input?.currency || 'token';
  if (!['sol', 'token', 'skr', 'play'].includes(currency)) throw new Error('Invalid payment currency.');
  const settings = await competitionConfig.get();
  let season = null;
  let item = economyStore.getShopCatalogItem(itemId);
  if (itemId === 'season-pass') {
    season = await seasonStore.getCurrentSeason();
    if (!settings.seasonPass.enabled) throw new Error('Season pass sales are disabled.');
    if (currency === 'token') throw new Error('Season passes support SKR, PLAY or SOL.');
    if (input.seasonId && input.seasonId !== season.id) throw new Error('Season has changed; refresh the shop.');
    if (await competitionStore.getPass(player.id, season.id)) throw new Error('Season pass already owned.');
    if (Date.parse(season.endsAt) - Date.now() < QUOTE_TTL_MS + MAX_CLOCK_SKEW_MS) throw new Error('Season pass checkout has closed for this season.');
    item = { ...settings.seasonPass };
  } else if (item) {
    item.skrPrice = settings.shopSkrPrices[itemId] ?? null;
    if (Object.hasOwn(settings.shopSolPrices || {}, itemId)) item.solPrice = settings.shopSolPrices[itemId];
  }
  if (item === null) throw new Error('ITEM NOT FOUND');
  if (currency === 'play' || currency === 'skr') {
    item[currency + 'Price'] = await tokenPricing.price(settings, itemId, currency, item.solPrice);
  }
  const token = paymentToken(currency, config);
  const tokenMint = new PublicKey(token.mint), tokenProgram = new PublicKey(token.programId);

  let wallet;
  try {
    wallet = new PublicKey(String(input?.walletAddress || player.walletAddress || ''));
  } catch {
    throw new Error('Invalid wallet address.');
  }
  if (player.provider !== 'wallet' || wallet.toBase58() !== player.walletAddress) throw new Error('Payment wallet must match the authenticated wallet.');

  const amountAtomic = currency === 'sol' ? skrToken.atomic(item.solPrice, 9)
    : currency === 'skr' ? skrToken.atomic(item.skrPrice, token.decimals)
    : currency === 'play' ? skrToken.atomic(item.playPrice, token.decimals) : skrToken.atomic(item.price, TOKEN_DECIMALS);
  const issuedAt = Date.now();
  const payload = {
    v: 2,
    id: crypto.randomUUID(),
    playerId: player.id,
    walletAddress: wallet.toBase58(),
    itemId,
    currency,
    amountAtomic: amountAtomic.toString(),
    treasury: config.treasury.toBase58(),
    tokenMint: token.mint,
    tokenProgram: token.programId,
    tokenDecimals: token.decimals,
    seasonId: season?.id || null,
    network: NETWORK,
    issuedAt,
    expiresAt: issuedAt + QUOTE_TTL_MS,
  };
  const connection = new Connection(config.rpcUrl, 'confirmed');
  if (currency === 'skr' || currency === 'play') await skrToken.validateMint(connection, token);
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
  const transaction = new Transaction({ feePayer: wallet, recentBlockhash: blockhash });
  transaction.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 250_000 }));
  // Bind the fee policy into the quoted message too. Wallet-added priority
  // instructions would invalidate its exact-message hash after approval.
  transaction.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 0 }));

  let source = null;
  let destination = null;
  if (currency === 'sol') {
    transaction.add(SystemProgram.transfer({
      fromPubkey: wallet,
      toPubkey: config.treasury,
      lamports: amountAtomic,
    }));
  } else {
    source = getAssociatedTokenAddressSync(
      tokenMint,
      wallet,
      false,
      tokenProgram,
      ASSOCIATED_TOKEN_PROGRAM_ID,
    );
    destination = getAssociatedTokenAddressSync(
      tokenMint,
      config.treasury,
      false,
      tokenProgram,
      ASSOCIATED_TOKEN_PROGRAM_ID,
    );
    transaction.add(createAssociatedTokenAccountIdempotentInstruction(
      wallet,
      destination,
      config.treasury,
      tokenMint,
      tokenProgram,
      ASSOCIATED_TOKEN_PROGRAM_ID,
    ));
    transaction.add(createTransferCheckedInstruction(
      source,
      tokenMint,
      destination,
      wallet,
      amountAtomic,
      token.decimals,
      [],
      tokenProgram,
    ));
  }

  // cherryIdentity is set only by the server's verified Cherry session. Append
  // the reference before simulation and hashing so the wallet signs exactly
  // the same message the quote and the server verify.
  attributeTransfer(transaction.instructions[transaction.instructions.length - 1], player.cherryIdentity === true);
  transaction.add(new TransactionInstruction({
    programId: MEMO_PROGRAM_ID,
    keys: [],
    data: Buffer.from(`${MEMO_PREFIX}${payload.id}`, 'utf8'),
  }));
  const simulationTransaction = new VersionedTransaction(new TransactionMessage({
    payerKey: wallet,
    recentBlockhash: blockhash,
    instructions: transaction.instructions,
  }).compileToV0Message());
  const simulation = await connection.simulateTransaction(simulationTransaction, {
    commitment: 'confirmed',
    sigVerify: false,
  });
  if (simulation.value.err) {
    throw new Error(await describePreparationFailure({ connection, wallet, source, destination,
      message: simulationTransaction.message, amountAtomic, currency }));
  }

  // Bind the quote to the exact transaction message before the wallet signs it.
  const originalTransaction = transaction.serialize({ requireAllSignatures: false, verifySignatures: false });
  payload.messageHash = crypto.createHash('sha256').update(originalTransaction.subarray(65)).digest('hex');
  // The authenticated quote carries the original message so the server can
  // compare it with any wallet-added Lighthouse assertions before broadcast.
  payload.originalTransaction = originalTransaction.toString('base64');
  payload.lastValidBlockHeight = lastValidBlockHeight;
  return {
    quoteToken: signPayload(payload, config.quoteSecret),
    transaction: payload.originalTransaction,
    blockhash,
    lastValidBlockHeight,
    expiresAt: new Date(payload.expiresAt).toISOString(),
    network: NETWORK,
    rpcUrl: PUBLIC_RPC_URL,
    treasury: config.treasury.toBase58(),
    tokenMint: token.mint,
    currency,
    amountAtomic: amountAtomic.toString(),
    seasonId: season?.id || null,
  };
}

async function diagnosticRead(read) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(read),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Balance check timed out')), 2500); }),
    ]);
  } finally { clearTimeout(timer); }
}

// Diagnostics run only after simulation fails. They never change or submit the
// transaction, and a failed RPC lookup is not treated as a zero balance.
async function describePreparationFailure({ connection, wallet, source, destination, message, amountAtomic, currency }) {
  const [walletResult, feeResult, sourceResult, destinationResult] = await Promise.allSettled([
    diagnosticRead(() => connection.getBalance(wallet, 'confirmed')),
    diagnosticRead(() => connection.getFeeForMessage(message, 'confirmed')),
    source ? diagnosticRead(() => connection.getAccountInfo(source, 'confirmed')) : Promise.resolve(null),
    destination ? diagnosticRead(() => connection.getAccountInfo(destination, 'confirmed')) : Promise.resolve(null),
  ]);
  let tokenShort = false;
  if (source && sourceResult.status === 'fulfilled') {
    if (sourceResult.value === null) tokenShort = true;
    else {
      try {
        const result = await diagnosticRead(() => connection.getTokenAccountBalance(source, 'confirmed'));
        const amount = result?.value?.amount;
        if (typeof amount === 'string' && /^\d+$/.test(amount)) tokenShort = BigInt(amount) < amountAtomic;
      } catch { /* The account may be unavailable or invalid; do not invent a balance. */ }
    }
  }
  let solShort = false, accountSetup = false;
  if (walletResult.status === 'fulfilled' && Number.isSafeInteger(walletResult.value) && walletResult.value >= 0) {
    const balance = BigInt(walletResult.value);
    const feeValue = feeResult.status === 'fulfilled' ? feeResult.value?.value : null;
    const fee = Number.isSafeInteger(feeValue) && feeValue >= 0 ? BigInt(feeValue) : null;
    const transfer = currency === 'sol' ? amountAtomic : 0n;
    solShort = balance < transfer || (fee !== null && balance < transfer + fee);
    if (!solShort && source && fee !== null && destinationResult.status === 'fulfilled' && destinationResult.value === null) {
      try {
        // Token accounts cannot require less than the base account size; token
        // extensions can require more, so this is a conservative lower bound.
        const rent = await diagnosticRead(() => connection.getMinimumBalanceForRentExemption(ACCOUNT_SIZE, 'confirmed'));
        if (Number.isSafeInteger(rent) && rent >= 0 && balance < fee + BigInt(rent)) {
          solShort = true; accountSetup = true;
        }
      } catch { /* Unknown setup cost is not evidence of insufficient SOL. */ }
    }
  }
  const problems = [];
  if (tokenShort) {
    const ticker = currency === 'skr' ? 'SKR' : currency === 'play' ? 'PLAY' : 'BATC';
    problems.push(`Not enough ${ticker} in the payment account for this purchase.`);
  }
  if (solShort) problems.push(currency === 'sol'
    ? 'Not enough SOL to cover the purchase and network fees.'
    : accountSetup ? 'Not enough SOL for network fees and token account setup.' : 'Not enough SOL for network fees.');
  return problems.length ? problems.join(' ') : 'The payment could not be prepared. Please try again.';
}

// Read-only wallet balances use the selected chain. Devnet's SKR replacement is
// read below; the legacy BATC mint is mainnet-only and does not exist on Devnet.
async function getWalletBalances(walletAddress) {
  let wallet;
  try {
    wallet = new PublicKey(String(walletAddress || '').trim());
  } catch {
    throw new Error('Invalid wallet address.');
  }

  const tokenMint = NETWORK === 'devnet' ? null : new PublicKey(TOKEN_MINT);
  const rpcUrl = String(
    process.env.BATTLECITY_SHOP_SOLANA_RPC_URL || PUBLIC_RPC_URL,
  ).trim();
  const connection = new Connection(rpcUrl, 'confirmed');
  const [lamports, tokenAccounts] = await Promise.all([
    connection.getBalance(wallet, 'confirmed'),
    tokenMint
      ? connection.getParsedTokenAccountsByOwner(wallet, { mint: tokenMint })
      : Promise.resolve({ value: [] }),
  ]);
  const tokenAmount = tokenAccounts.value.reduce((total, account) => {
    const amount = account.account.data.parsed?.info?.tokenAmount?.amount;
    return total + (typeof amount === 'string' ? Number(amount) : 0);
  }, 0);
  const skr = skrToken.config();
  let skrAmount = null;
  if (skr) {
    const accounts = await connection.getParsedTokenAccountsByOwner(wallet, { mint: new PublicKey(skr.mint) });
    skrAmount = accounts.value.reduce((total, a) => total + BigInt(a.account.data.parsed?.info?.tokenAmount?.amount || '0'), 0n);
  }
  const play = playToken.config();
  let playAmount = null;
  if (play) {
    const accounts = await connection.getParsedTokenAccountsByOwner(wallet, { mint: new PublicKey(play.mint) });
    playAmount = accounts.value.reduce((total, a) => total + BigInt(a.account.data.parsed?.info?.tokenAmount?.amount || '0'), 0n);
  }

  return {
    walletAddress: wallet.toBase58(),
    solBalance: lamports / LAMPORTS_PER_SOL,
    tokenBalance: tokenAmount / 10 ** TOKEN_DECIMALS,
    skrBalance: skrAmount === null ? null : formatAtomic(skrAmount, skr.decimals),
    skrBalanceAtomic: skrAmount?.toString() ?? null,
    skrMint: skr?.mint || null,
    playBalance: playAmount === null ? null : formatAtomic(playAmount, play.decimals),
    playBalanceAtomic: playAmount?.toString() ?? null,
    playMint: play?.mint || null,
  };
}

async function verifyPurchase(player, input) {
  const config = getConfig();
  assertConfigured(config);
  const signature = String(input?.signature || '');
  if (!/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(signature)) {
    throw new Error('Invalid transaction signature.');
  }
  const quoteToken = String(input?.quoteToken || '');
  const quote = verifyQuoteToken(quoteToken, config.quoteSecret);
  const existing = await shopPaymentStore.readPayment(quote.id);
  if (existing) {
    if (quote.walletAddress !== player.walletAddress || existing.playerId !== player.id || existing.signature !== signature || quote.playerId !== player.id) throw new Error('Payment already used.');
    return { ok: true, statusText: 'PURCHASE ALREADY VERIFIED', txHash: signature,
      account: economyStore.toPublicAccount(await economyStore.readAccount(player.id)),
      seasonPass: quote.seasonId ? await competitionStore.getPass(player.id, quote.seasonId) : null };
  }
  const token = paymentToken(quote.currency, config);
  const paymentConfig = { ...config, tokenMint: new PublicKey(token.mint), tokenProgramId: new PublicKey(token.programId), tokenDecimals: token.decimals };
  validateQuote(quote, paymentConfig, player);
  const transaction = await solanaRpc.getTransaction(signature, config.rpcUrl);
  if (transaction === null) throw new Error('Transaction is not confirmed on Solana ' + NETWORK + ' yet.');
  verifyPayment(transaction, quote, paymentConfig);
  const confirmedAt = transaction.blockTime
    ? new Date(transaction.blockTime * 1000).toISOString()
    : new Date().toISOString();

  const result = await shopPaymentStore.consumePayment({
    signature,
    quoteId: quote.id,
    playerId: player.id,
    walletAddress: quote.walletAddress,
    itemId: quote.itemId,
    currency: quote.currency,
    amountAtomic: quote.amountAtomic,
    confirmedAt,
  }, async (inserted) => {
    if (inserted) {
      await referralStore.accruePayment({ signature, playerId: player.id, currency: quote.currency, amountAtomic: quote.amountAtomic, confirmedAt,
        eligibleAt: new Date(quote.issuedAt).toISOString(), network: quote.network, mint: quote.currency === 'sol' ? null : token.mint,
        tokenProgram: quote.currency === 'sol' ? null : token.programId, decimals: quote.currency === 'sol' ? 9 : token.decimals });
      if (quote.itemId === 'season-pass') {
        const season = await seasonStore.readSeason(quote.seasonId);
        if (!season) throw new Error('Season not found.');
        await competitionStore.grantPass(player.id, season, signature, confirmedAt);
        await ledgerStore.appendEntries({ playerId: player.id, walletAddress: quote.walletAddress,
          currency: quote.currency, amount: -Number(formatAtomic(BigInt(quote.amountAtomic), quote.currency === 'sol' ? 9 : token.decimals)),
          reason: 'season-pass', sourceType: 'season-pass', sourceId: signature });
        return economyStore.toPublicAccount(await economyStore.ensureAccountForPlayer(player));
      }
      return economyStore.grantOnChainPurchaseForPlayer(
        player,
        quote.itemId,
        quote.currency,
        signature,
        quote.walletAddress,
        { [quote.currency === 'sol' ? 'solPrice' : quote.currency === 'skr' ? 'skrPrice' : quote.currency === 'play' ? 'playPrice' : 'price']:
          Number(formatAtomic(BigInt(quote.amountAtomic), quote.currency === 'sol' ? 9 : token.decimals)) },
      );
    }
    const account = await economyStore.readAccount(player.id);
    return economyStore.toPublicAccount(account);
  });

  return {
    ok: true,
    statusText: result.inserted ? `BOUGHT ${quote.itemId.toUpperCase()}` : 'PURCHASE ALREADY VERIFIED',
    txHash: signature,
    account: result.account,
    seasonPass: quote.seasonId ? await competitionStore.getPass(player.id, quote.seasonId) : null,
  };
}

// A sign-and-send wallet can broadcast while its response is lost. Recover by
// the authenticated quote's unique memo; absence from RPC history is never
// treated as proof that no payment was submitted.
async function recoverPurchase(player, input, connection = null) {
  const config = getConfig();
  assertConfigured(config);
  const quote = verifyQuoteToken(input?.quoteToken, config.quoteSecret);
  const token = paymentToken(quote.currency, config);
  const paymentConfig = { ...config, tokenMint: new PublicKey(token.mint),
    tokenProgramId: new PublicKey(token.programId), tokenDecimals: token.decimals };
  validateQuote(quote, paymentConfig, player);
  const existing = await shopPaymentStore.readPayment(quote.id);
  if (existing) return verifyPurchase(player, { quoteToken: input.quoteToken, signature: existing.signature });
  connection ||= new Connection(config.rpcUrl, 'confirmed');
  const pending = { ok: false, pending: true, statusText: 'Payment status is not yet known. Check this payment before trying again.' };
  const signature = String(input?.signature || '');
  if (signature) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(signature)) throw new Error('Invalid transaction signature.');
    try { return await verifyPurchase(player, { quoteToken: input.quoteToken, signature }); } catch { /* Check finalized failure below. */ }
    try {
      const status = (await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
      if (status?.err && status.confirmationStatus === 'finalized') {
        const tx = await solanaRpc.getTransaction(signature, config.rpcUrl);
        if (tx?.meta?.err) {
          // Check that this finalized failure belongs to this wallet and quote;
          // a failed unrelated signature must not release the pending purchase.
          verifyPayment({ ...tx, meta: { ...tx.meta, err: null } }, quote, paymentConfig);
          return { ok: false, terminal: true, statusText: 'Payment failed on chain. No items were granted.' };
        }
      }
    } catch { /* Missing or inconsistent chain evidence remains pending. */ }
    return pending;
  }
  let before, missingMemoLookups = 0;
  for (let page = 0; page < 5; page++) {
    const records = await connection.getSignaturesForAddress(new PublicKey(quote.walletAddress),
      { limit: 100, ...(before ? { before } : {}) }, 'confirmed');
    for (const record of records) {
      if (record.err || (Number.isFinite(record.blockTime) &&
        (record.blockTime * 1000 < quote.issuedAt - MAX_CLOCK_SKEW_MS || record.blockTime * 1000 > quote.expiresAt + MAX_CLOCK_SKEW_MS))) continue;
      const matchingMemo = typeof record.memo === 'string' && record.memo.includes(`${MEMO_PREFIX}${quote.id}`);
      const unknownMemo = record.memo == null && missingMemoLookups < 20;
      if (!matchingMemo && !unknownMemo) continue;
      if (unknownMemo) missingMemoLookups++;
      try { return await verifyPurchase(player, { quoteToken: input.quoteToken, signature: record.signature }); }
      catch { /* A candidate may be unrelated or not available at the RPC yet. */ }
    }
    if (records.length < 100 || records.some(r => Number.isFinite(r.blockTime)
      && r.blockTime * 1000 < quote.issuedAt - MAX_CLOCK_SKEW_MS)) break;
    before = records[records.length - 1].signature;
  }
  return pending;
}

function validateRecoveryAttempt(player, input) {
  const config = getConfig();
  assertConfigured(config);
  const quoteToken = String(input?.quoteToken || '');
  if (quoteToken.length > 12000) throw new Error('Invalid quote token.');
  const quote = verifyQuoteToken(quoteToken, config.quoteSecret);
  const token = paymentToken(quote.currency, config);
  validateQuote(quote, { ...config, tokenMint: new PublicKey(token.mint),
    tokenProgramId: new PublicKey(token.programId), tokenDecimals: token.decimals }, player);
  const signature = String(input?.signature || '');
  if (signature && !/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(signature)) throw new Error('Invalid transaction signature.');
  return { quoteId: quote.id, playerId: quote.playerId, walletAddress: quote.walletAddress,
    itemId: quote.itemId, currency: quote.currency, amountAtomic: String(quote.amountAtomic),
    decimals: quote.currency === 'sol' ? 9 : token.decimals, network: quote.network,
    quoteToken, signature: signature || null, issuedAt: quote.issuedAt, expiresAt: quote.expiresAt };
}

function validateQuote(quote, config, player) {
  if (![1, 2].includes(quote.v)
    || quote.playerId !== player.id
    || quote.network !== NETWORK
    || quote.treasury !== config.treasury.toBase58()
    || quote.tokenMint !== config.tokenMint.toBase58()
    || (!economyStore.getShopCatalogItem(quote.itemId) && !(quote.v === 2 && quote.itemId === 'season-pass' && /^season-\d+$/.test(quote.seasonId)))
    || !['sol', 'token', 'skr', 'play'].includes(quote.currency)
    || (quote.currency === 'play' && quote.v !== 2)
    || (quote.itemId === 'season-pass' && quote.currency === 'token')
    || !/^\d+$/.test(String(quote.amountAtomic || ''))
    || !Number.isFinite(quote.issuedAt)
    || !Number.isFinite(quote.expiresAt)
    || quote.expiresAt <= quote.issuedAt
    || quote.expiresAt - quote.issuedAt > QUOTE_TTL_MS) {
    throw new Error('Quote does not match the ' + NETWORK + ' shop.');
  }
  if (quote.v === 2 && (quote.tokenProgram !== config.tokenProgramId.toBase58() || quote.tokenDecimals !== config.tokenDecimals)) {
    throw new Error('Quote token does not match the shop.');
  }
  if (quote.walletAddress !== player.walletAddress) throw new Error('Payment wallet does not match the authenticated wallet.');
  try {
    if (new PublicKey(quote.walletAddress).toBase58() !== quote.walletAddress) throw new Error();
  } catch {
    throw new Error('Quote contains an invalid wallet address.');
  }
  // V2 signs an exact server price. An admin price edit must not invalidate
  // the wallet transaction during its short checkout window.
  if (quote.v === 2) {
    if (BigInt(quote.amountAtomic) <= 0n || BigInt(quote.amountAtomic) > 18446744073709551615n) throw new Error('Invalid payment amount.');
    return;
  }
  const item = economyStore.getShopCatalogItem(quote.itemId);
  const expected = quote.currency === 'sol'
    ? BigInt(Math.round(item.solPrice * 1_000_000_000))
    : BigInt(item.price) * 1_000_000n;
  if (BigInt(quote.amountAtomic) !== expected) {
    throw new Error('Quote price no longer matches the shop catalog.');
  }
}

async function submitPurchase(player, input, connection = null) {
  const config = getConfig();
  assertConfigured(config);
  const quote = verifyQuoteToken(input?.quoteToken, config.quoteSecret);
  const token = paymentToken(quote.currency, config);
  validateQuote(quote, { ...config, tokenMint: new PublicKey(token.mint),
    tokenProgramId: new PublicKey(token.programId), tokenDecimals: token.decimals }, player);
  const encoded = input?.signedTransaction;
  if (typeof encoded !== 'string' || encoded.length > 2000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error('Invalid signed transaction.');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > 1232 || bytes[0] !== 1) throw new Error('Invalid shop transaction size or signatures.');
  const transaction = VersionedTransaction.deserialize(bytes);
  const message = bytes.subarray(65);
  const signedHash = crypto.createHash('sha256').update(message).digest('hex');
  const original = quote.originalTransaction ? Buffer.from(quote.originalTransaction, 'base64') : null;
  const originalHash = original && original[0] === 1 && original.length > 65 && original.length <= 1232
    ? crypto.createHash('sha256').update(original.subarray(65)).digest('hex') : null;
  const matches = signedHash === quote.messageHash || (originalHash === quote.messageHash
    && matchesApprovedTransaction(original, bytes));
  const wallet = new PublicKey(player.walletAddress);
  const publicKey = crypto.createPublicKey({ format: 'der', type: 'spki',
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), wallet.toBuffer()]) });
  if (!/^[a-f0-9]{64}$/.test(quote.messageHash || '') || !matches
    || transaction.version !== 'legacy' || transaction.message.header.numRequiredSignatures !== 1
    || !transaction.message.staticAccountKeys[0].equals(wallet)
    || !crypto.verify(null, message, publicKey, Buffer.from(transaction.signatures[0]))) {
    throw new Error('Signed transaction does not match the shop quote.');
  }
  const bs58Module = require('bs58'), bs58 = bs58Module.default || bs58Module;
  const signature = bs58.encode(transaction.signatures[0]);
  const existing = await shopPaymentStore.readPayment(quote.id);
  if (existing) return { ...await verifyPurchase(player, { quoteToken: input.quoteToken, signature }), signature };
  connection ||= new Connection(config.rpcUrl, 'confirmed');
  // Late retries can reconcile a confirmed payment, but never broadcast an expired quote.
  if (Date.now() > quote.expiresAt) {
    try { return { ...await verifyPurchase(player, { quoteToken: input.quoteToken, signature }), signature }; }
    catch {
      try {
        let status = (await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
        if (status?.err && status.confirmationStatus === 'finalized') {
          return { ok: false, terminal: true, signature, statusText: 'Payment failed on chain. No items were granted.' };
        }
        if (!status && Number.isSafeInteger(quote.lastValidBlockHeight)
          && await connection.getBlockHeight('finalized') > quote.lastValidBlockHeight) {
          status = (await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
          if (!status && !await solanaRpc.getTransaction(signature, config.rpcUrl)) {
            return { ok: false, terminal: true, signature, statusText: 'Payment expired without confirmation. No items were granted.' };
          }
        }
      } catch { /* Uncertain RPC results retain the receipt for another check. */ }
      return { ok: false, pending: true, signature, statusText: 'Check this payment before making another purchase.' };
    }
  }
  try {
    const sent = await connection.sendRawTransaction(bytes, { skipPreflight: false, maxRetries: 3 });
    if (sent !== signature) throw new Error('Unexpected payment signature.');
    return { ok: true, submitted: true, signature, statusText: 'PAYMENT SUBMITTED' };
  } catch {
    // A network timeout can occur after submission. The client retains the exact
    // signed bytes and signature, and retries verification instead of paying again.
    return { ok: false, pending: true, signature, statusText: 'Payment confirmation is pending. Check this payment.' };
  }
}

function verifyPayment(transaction, quote, config) {
  if (transaction.meta?.err !== null) {
    throw new Error('Transaction failed on chain.');
  }
  if (!Number.isFinite(transaction.blockTime)) {
    throw new Error('Transaction confirmation time is unavailable.');
  }
  const confirmedAt = transaction.blockTime * 1000;
  if (confirmedAt < quote.issuedAt - MAX_CLOCK_SKEW_MS
    || confirmedAt > quote.expiresAt + MAX_CLOCK_SKEW_MS) {
    throw new Error('Payment was confirmed outside the quote validity window.');
  }
  const accountKeys = transaction.transaction?.message?.accountKeys || [];
  const signed = accountKeys.some((key) => (
    key?.signer === true && key?.pubkey === quote.walletAddress
  ));
  if (!signed) throw new Error('Wallet did not sign this transaction.');

  const instructions = transaction.transaction?.message?.instructions || [];
  const transferMatches = quote.currency === 'sol'
    ? instructions.some((instruction) => {
      const parsed = instruction?.parsed;
      return instruction?.program === 'system'
        && parsed?.type === 'transfer'
        && parsed?.info?.source === quote.walletAddress
        && parsed?.info?.destination === config.treasury.toBase58()
        && BigInt(parsed?.info?.lamports || 0) === BigInt(quote.amountAtomic);
    })
    : matchesTokenTransfer(instructions, quote, config);
  if (!transferMatches) throw new Error('Confirmed payment does not match the shop quote.');

  const expectedMemo = `${MEMO_PREFIX}${quote.id}`;
  const memoMatches = instructions.some((instruction) => (
    instruction?.programId === MEMO_PROGRAM_ID.toBase58()
      || instruction?.program === 'spl-memo'
  ) && instruction?.parsed === expectedMemo);
  if (!memoMatches) throw new Error('Confirmed payment is missing its shop quote memo.');
}

function matchesTokenTransfer(instructions, quote, config) {
  const wallet = new PublicKey(quote.walletAddress);
  const program = config.tokenProgramId || TOKEN_2022_PROGRAM_ID;
  const decimals = config.tokenDecimals ?? TOKEN_DECIMALS;
  const source = getAssociatedTokenAddressSync(
    config.tokenMint, wallet, false, program, ASSOCIATED_TOKEN_PROGRAM_ID,
  ).toBase58();
  const destination = getAssociatedTokenAddressSync(
    config.tokenMint, config.treasury, false, program, ASSOCIATED_TOKEN_PROGRAM_ID,
  ).toBase58();
  return instructions.some((instruction) => {
    const parsed = instruction?.parsed;
    const info = parsed?.info;
    return instruction?.programId === program.toBase58()
      && parsed?.type === 'transferChecked'
      && info?.source === source
      && info?.destination === destination
      && info?.authority === quote.walletAddress
      && info?.mint === config.tokenMint.toBase58()
      && Number(info?.tokenAmount?.decimals) === decimals
      && BigInt(info?.tokenAmount?.amount || 0) === BigInt(quote.amountAtomic);
  });
}

function signPayload(payload, secret) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}
function formatAtomic(amount, decimals) {
  const whole = amount / 10n ** BigInt(decimals);
  const fraction = (amount % 10n ** BigInt(decimals)).toString().padStart(decimals, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function verifyQuoteToken(token, secret) {
  const [encoded, suppliedSignature] = String(token || '').split('.');
  if (!encoded || !suppliedSignature) throw new Error('Invalid quote token.');
  const expected = crypto.createHmac('sha256', secret).update(encoded).digest();
  const supplied = Buffer.from(suppliedSignature, 'base64url');
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    throw new Error('Quote signature is invalid.');
  }
  return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
}

module.exports = {
  NETWORK,
  TOKEN_MINT,
  TREASURY,
  createQuote,
  getWalletBalances,
  verifyPayment,
  verifyPurchase,
  recoverPurchase,
  validateRecoveryAttempt,
  submitPurchase,
  getConfig,
};
