// Independent evaluation. Do not use these queries to select training recipes.
// Usage: node --use-system-ca training/evaluate_search.js [model.js ...] [--notes-only]
// SciFact data and license: https://github.com/allenai/scifact/blob/master/LICENSE.md
// This script downloads the original release to a temporary cache and emits only metrics and IDs.
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { gunzipSync } = require('node:zlib');
require('../search-semantic.js');

const archiveURL = 'https://scifact.s3-us-west-2.amazonaws.com/release/latest/data.tar.gz';
const archiveHash = '11c621288d41ac144d29b13b0f8503b3820b7d6e8b1f6ff24dff335c196d76be';
const evaluationVersion = 'yddgraph-independent-1';
const sha = value => createHash('sha256').update(value).digest('hex');
const seeded = (data, key, seed) => data.map(item => [sha(`${evaluationVersion}:${seed}:${key(item)}`), item])
  .sort(([a], [b]) => a.localeCompare(b)).map(([, item]) => item);
const round = value => Number.isFinite(value) ? Number(value.toFixed(4)) : null;
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
const tokens = text => String(text).normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]{2,}/gu) || [];

async function scifactArchive() {
  const cache = path.join(os.tmpdir(), 'yddgraph-eval-scifact-11c62128.tgz');
  const cached = await fs.readFile(cache).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (cached && sha(cached) === archiveHash) return cached;
  const response = await fetch(archiveURL, { signal: AbortSignal.timeout(45000) });
  if (!response.ok) throw new Error(`SciFact download failed with HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha(bytes) !== archiveHash) throw new Error('SciFact archive checksum changed');
  await fs.writeFile(cache, bytes);
  return bytes;
}

function jsonlFiles(archive, filenames) {
  const tar = gunzipSync(archive);
  const result = new Map();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const name = tar.toString('utf8', offset, offset + 100).split('\0', 1)[0];
    if (!name) break;
    const size = parseInt(tar.toString('ascii', offset + 124, offset + 136).replace(/\0/g, '').trim(), 8);
    if (!Number.isSafeInteger(size) || offset + 512 + size > tar.length) throw new Error('Invalid SciFact tar entry');
    if (filenames.includes(name)) {
      const text = tar.toString('utf8', offset + 512, offset + 512 + size).trim();
      result.set(name, text.split(/\r?\n/).map(line => JSON.parse(line)));
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  for (const filename of filenames) if (!result.has(filename)) throw new Error(`Missing SciFact entry ${filename}`);
  return result;
}

function bm25(documents) {
  const frequencies = new Map();
  const entries = documents.map(document => {
    const terms = tokens(document.label + ' ' + document.body);
    const counts = new Map();
    for (const token of terms) counts.set(token, (counts.get(token) || 0) + 1);
    for (const token of counts.keys()) frequencies.set(token, (frequencies.get(token) || 0) + 1);
    return { id: document.id, length: terms.length, counts };
  });
  const average = mean(entries.map(entry => entry.length)) || 1;
  return query => {
    const terms = [...new Set(tokens(query))].filter(token => frequencies.has(token)).map(token => {
      const count = frequencies.get(token);
      return [token, Math.log1p((entries.length - count + .5) / (count + .5))];
    });
    return entries.map(entry => {
      const scale = 1.2 * (.25 + .75 * entry.length / average);
      const score = terms.reduce((sum, [token, idf]) => {
        const count = entry.counts.get(token) || 0;
        return sum + idf * 2.2 * count / (count + scale || 1);
      }, 0);
      return { id: entry.id, score };
    }).sort((a, b) => b.score - a.score);
  };
}

async function scientificSuite() {
  const files = jsonlFiles(await scifactArchive(), ['data/corpus.jsonl', 'data/claims_dev.jsonl']);
  const records = files.get('data/corpus.jsonl').map(item => ({
    id: String(item.doc_id), label: item.title, body: item.abstract.join(' '),
  }));
  const allIds = new Set(records.map(record => record.id));
  const candidates = files.get('data/claims_dev.jsonl').map(item => ({
    id: String(item.id), text: item.claim, gold: Object.keys(item.evidence || {}).filter(id => allIds.has(id)),
  })).filter(query => query.gold.length);
  const queries = seeded(candidates, query => query.id, 'claim').slice(0, 48);
  const rank = bm25(records);
  const pool = new Set(queries.flatMap(query => query.gold));
  for (const query of queries) {
    for (const { id } of rank(query.text).filter(row => !query.gold.includes(row.id)).slice(0, 4)) pool.add(id);
  }
  const random = seeded(records.filter(record => !pool.has(record.id)), record => record.id, 'decoy').slice(0, 60);
  for (const record of random) pool.add(record.id);
  const documents = seeded(records.filter(record => pool.has(record.id)), record => record.id, 'scientific-order');
  return { name: 'scifact-fixed-pool', source: archiveURL, sourceSha256: archiveHash, documents, queries };
}

function everydaySuite() {
  // Original fixtures authored for this independent evaluation. Released under CC0-1.0.
  const rows = [
    ['guitar', 'Neck relief', 'The feeler gauge checks the gap at the seventh fret. A slight bow in the guitar neck keeps vibrating strings from striking the middle frets.', 'fresh strings still rattle halfway up the fretboard'],
    ['bike', 'Glazed rim pads', 'Bike brake shoes harden to a glassy finish after repeated heat cycles. Inspect the rim surface and the pad for grit before replacing the shoes.', 'what causes the squeal when I stop the bicycle'],
    ['sewing', 'Lower thread tension', 'A nest of loose stitches under the fabric often starts with top thread slipping outside its tension disks. Rethread the machine with the presser foot up.', 'my sewing machine makes little loops on the underside'],
    ['spreadsheet', 'Import date column', 'The CSV exporter emits month/day/year but the importer assumes day/month/year. Set the source locale when mapping the date field.', 'why does the spreadsheet turn march fourth into april third'],
    ['compost', 'Pile moisture', 'Kitchen scraps decompose best with air and roughly the moisture of a wrung-out sponge. Turn an oversaturated heap and mix in shredded cardboard or dry autumn leaves.', 'food waste bin is soggy and smells after rain'],
    ['access', 'Revoked shared albums', 'Digital copies downloaded from a shared photo album remain on the recipient device. Revoking the original invitation ends future access to the published album.', 'does removing someone from the photo link erase what they saved'],
    ['freezer', 'Evaporator icing', 'Frost across the rear freezer vents blocks cold airflow to the refrigerator compartment. Check the defrost cycle before adjusting the temperature dial.', 'the fridge side is warming up but the frozen section stays cold'],
    ['train', 'Interchange time', 'The northbound platform is across the concourse behind two lifts. Plan a twelve-minute buffer for making the connecting train with luggage.', 'can I catch the next rail departure if I only have a short transfer'],
    ['camera', 'White balance presets', 'Tungsten bulbs warm indoor photographs. Use a neutral target for a custom white balance or select the matching lighting preset when shooting JPEG.', 'why do white shirts look orange in my photos at home'],
    ['event', 'Venue access requests', 'The registration form asks about wheelchair seating, interpretation, and dietary accommodations. Send this list to venue staff before orders close.', 'where do guests tell us they need a ramp or a different meal'],
    ['trail', 'Reading terrain', 'Closely spaced contour lines indicate a steep slope. Lines spread farther apart in nearly level terrain. The interval gives the elevation change between contour marks.', 'which part of this hiking map is a hard uphill climb'],
    ['plumbing', 'Guest bath drain trap', 'The curved section below the basin retains water as a seal against sewer gas. A sink that sits unused for a month may lose this water by evaporation.', 'the bathroom smells like sewage when nobody uses the sink for weeks'],
    ['invoice', 'Disputing a card charge', 'Record the statement transaction date and merchant descriptor. For a duplicate card charge, retain both receipts and open a billing dispute with the issuer.', 'store charged my credit card twice and I want it reversed'],
    ['screens', 'Keyboard focus order', 'The first tab stop should follow the reading order, and each field needs an accessible name. A visible outline helps users locate keyboard focus.', 'how does someone fill out this page without touching the mouse'],
    ['workshop', 'Fastener torque', 'Exceeding the torque specification deforms threads before the bolt feels fully seated. Use a calibrated wrench and stop at the specified value.', 'I keep stripping screws by tightening too much'],
    ['sprouts', 'Seedling collapse', 'Damping off causes a narrow dark spot at the stem base. Fungal growth spreads in cold wet potting soil and in trays with weak airflow.', 'my tiny plants fall over shortly after germinating'],
    ['flour', 'Sourdough proofing', 'The dough is ready when it springs back slowly after a gentle poke. A cold kitchen prolongs fermentation and delays the final rise.', 'bread dough barely got bigger overnight in a chilly room'],
    ['slides', 'Embedding typefaces', 'Some fonts disappear after moving a presentation to a different device. Embed the fonts where permitted to retain the author typography.', 'my deck looks different on the conference laptop'],
    ['packing', 'Store outdoor quilts', 'Long-term compression flattens down loft. Air-dry the sleeping bag and keep it loosely in a breathable storage sack between trips.', 'should I leave the sleeping bag squashed in its little sack all winter'],
    ['gutter', 'Downspout extension', 'A short outlet spills rain beside the foundation. An extension carries roof runoff downhill clear of the basement wall.', 'there is water creeping into the cellar every storm'],
    ['wood', 'Sanding with grain', 'Move sandpaper with the wood grain to avoid scratches that show through varnish. Blow sawdust off the table before finishing.'],
    ['music', 'Rehearsal cables', 'Buzz from the amplifier can be a bad audio cable or a loose power connection. Swap leads with a known working set to isolate the rattle.'],
    ['pipes', 'Tank float valve', 'A toilet that keeps running may have a float set too high. The valve continues filling the tank and water escapes through its overflow tube.'],
    ['cards', 'Tally cash receipts', 'The monthly expense ledger distinguishes card purchases from cash withdrawals. Photograph paper receipts before they fade.'],
    ['travel', 'Town shuttle service', 'A small electric bus runs the airport loop between the vehicle rental desk and departures. Night service arrives every half hour.'],
    ['thermostat', 'Room air vents', 'A blocked return grill prevents air circulation in the living room. Clean the grille and check the furnace filter before calling the installer.'],
    ['flash', 'Flash distance', 'The light from a small portable flash drops rapidly with distance. Double the subject distance and increase exposure to preserve brightness.'],
    ['soil', 'Mixing potting soil', 'Perlite and bark keep a container mix from compacting. Seedlings in the propagation room need bright light once their first true leaves appear.'],
  ];
  const unanswered = [
    'how many protons are in an argon atom',
    'can you explain gravitational lensing with a binary star',
    'where are the official results of the city election',
    'what are the opening rules of a chess game',
    'how do I calculate protein demand for a marathon',
    'is there a guide to ancient roman coin minting',
    'how do tidal cycles affect spawning salmon',
    'show the average lifetime of a neutron',
    'how does carbon dating measure a fossil age',
    'rules for transferring copyright of a short story',
    'why do metal bridges expand in direct sun',
    'where does an opera singer learn vibrato',
  ];
  const queries = rows.filter(row => row[3]).map(([id, , , text]) => ({ id: `note:${id}`, text, gold: [id] }));
  for (const [index, text] of unanswered.entries()) queries.push({ id: `none:${index}`, text, gold: [] });
  const documents = seeded(rows.map(([id, label, body]) => ({ id, label, body })), record => record.id, 'notes-order');
  return { name: 'everyday-notes', source: 'original fixtures (CC0-1.0)', documents, queries };
}

function passagesFor(documents) {
  return documents.flatMap(({ id, label, body }) => {
    const result = [];
    const words = body.trim().split(/\s+/).filter(Boolean);
    const shortLabel = label.split(/\s+/).slice(0, 10).join(' ');
    for (let start = 0; start < Math.max(1, words.length); start += 24) {
      result.push({ id: JSON.stringify([id, start]), label: shortLabel, body: words.slice(start, start + 30).join(' ') });
      if (start + 30 >= words.length) break;
    }
    return result;
  });
}

function scoreQuery(query, ranking) {
  const relevant = new Set(query.gold);
  const positions = ranking.map((row, index) => relevant.has(row.id) ? index + 1 : 0).filter(Boolean);
  return { id: query.id, topScore: ranking[0]?.score ?? -Infinity, firstRelevant: positions[0] ?? null,
    relevant: relevant.size, top10Relevant: positions.filter(rank => rank <= 10) };
}

function summarize(rows) {
  const positive = rows.filter(row => row.relevant), negative = rows.filter(row => !row.relevant);
  const pairs = positive.length && negative.length
    ? positive.flatMap(a => negative.map(b => a.topScore === b.topScore ? .5 : Number(a.topScore > b.topScore))) : [];
  const idealDCG = count => Array.from({ length: Math.min(10, count) }, (_, i) => 1 / Math.log2(i + 2)).reduce((a, b) => a + b, 0);
  return {
    nDCG10: round(mean(positive.map(row => row.top10Relevant.reduce((sum, rank) => sum + 1 / Math.log2(rank + 1), 0) / idealDCG(row.relevant)))),
    mrr10: round(mean(positive.map(row => row.top10Relevant.length ? 1 / row.top10Relevant[0] : 0))),
    recall10: round(mean(positive.map(row => row.top10Relevant.length / row.relevant))),
    hit1: round(mean(positive.map(row => Number(row.firstRelevant === 1)))),
    hit10: round(mean(positive.map(row => Number(row.top10Relevant.length > 0)))),
    noAnswerAUROC: pairs.length ? round(mean(pairs)) : null,
  };
}

async function measure(modelPath, suites) {
  delete globalThis.LGFSearchModel;
  delete require.cache[require.resolve(modelPath)];
  require(modelPath);
  const engine = await LGFSemantic.createSemantic({ model: globalThis.LGFSearchModel, worker: false, webgpu: false });
  try {
    const results = [];
    for (const suite of suites) {
      const passages = passagesFor(suite.documents);
      const passageDocuments = new Map(passages.map(passage => [passage.id, JSON.parse(passage.id)[0]]));
      const rankLexical = bm25(suite.documents);
      const modeled = [], lexical = [];
      const start = performance.now();
      for (const query of suite.queries) {
        const raw = await engine.search(query.text, passages);
        const seen = new Set(), ranking = [];
        for (const row of raw) {
          const id = passageDocuments.get(row.id);
          if (id === undefined || seen.has(id)) continue;
          seen.add(id);
          ranking.push({ id, score: row.score });
        }
        modeled.push(scoreQuery(query, ranking));
        lexical.push(scoreQuery(query, rankLexical(query.text)));
      }
      results.push({
        name: suite.name, source: suite.source, sourceSha256: suite.sourceSha256,
        snapshot: sha(JSON.stringify([suite.documents, suite.queries])),
        documents: suite.documents.length, passages: passages.length, queries: suite.queries.length,
        indexedAndRankedMs: Math.round(performance.now() - start),
        semantic: summarize(modeled), bm25: summarize(lexical),
        queryMetrics: modeled.map(row => ({ ...row, topScore: round(row.topScore) })),
      });
    }
    return { label: path.basename(modelPath), sha256: sha(await fs.readFile(modelPath)), model: engine.modelInfo, results };
  } finally { engine.dispose(); }
}

async function main() {
  const args = process.argv.slice(2);
  const supplied = args.filter(argument => !argument.startsWith('--')).map(argument => path.resolve(argument));
  const files = supplied.length ? supplied : [path.join(__dirname, '..', 'search-model.js')];
  const suites = [everydaySuite()];
  if (!args.includes('--notes-only')) suites.push(await scientificSuite());
  const models = [];
  for (const file of files) models.push(await measure(file, suites));
  process.stdout.write(JSON.stringify({ evaluation: evaluationVersion, models }, null, 2) + '\n');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
