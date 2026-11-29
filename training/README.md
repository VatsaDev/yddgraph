# Search model training

The browser search model uses a 48-dimensional token embedding, a single four-head self-attention block, and a 32-dimensional normalized embedding for each output token. It adds learned hashed bigram and trigram vectors to the input sequence. Retrieval ranks document tokens using cosine similarity and averages the strongest document-token match for each query token. Training directly optimizes these scores with in-batch contrastive negatives.

## Expanded corpus and tuning

Use Python 3.12, PyTorch 2.9.1 with CPU support, NumPy, and PyArrow. A candidate path and a separate metrics file let trials run alongside the browser. Run from the project root.

```powershell
$candidate = Join-Path $env:TEMP 'yddgraph-candidate.js'
$metrics = Join-Path $env:TEMP 'yddgraph-candidate-dev.json'
python -B -u training/train_tuned.py --steps 500 --batch 24 --threads 4 --lr 0.00065 --embedding-lr 0.00018 --warmup 0.05 --weight-decay 0.006 --schedule cosine --hard-negatives 1 --alignment 0.4 --eval-every 100 --output $candidate --metrics $metrics
```

The trial reports a quantized development result for every checkpoint. It writes the eligible candidate with the highest weighted development MRR. Topics receive 35% of the selection score, SQuAD 20%, QASC 18%, WordNet 17%, and PAWS 10%. `--select-from` can require a minimum number of optimizer steps for checkpoint selection. `--initialization incumbent` fine-tunes the prior browser weights with the same vocabulary. Use `--incumbent` to specify the exact earlier artifact for repeat runs. The default starts from GloVe and builds a vocabulary from the expanded training inputs.

`--mix` gives positive sampling weights as comma-separated `source=weight` entries. `--epochs` converts a fraction or multiple of the available corpus size into a number of draws. Each source is shuffled independently and repeated according to its sampling weight. The metrics record unique positives used, total positive draws, per-source effective epochs, and the number of harder negatives used. `--hard-negatives` adds human-labeled PAWS negatives where available and mines same-source alternatives with lexical overlap. The in-batch objective masks duplicate known positives.

Evaluate a fixed candidate on the reserved benchmark after development selection.

```powershell
python -B training/train_tuned.py --evaluate-artifact $candidate --test --metrics (Join-Path $env:TEMP 'yddgraph-candidate-test.json')
```

### Shipped checkpoint

Six 500-step trials screened learning rates, weight decay, token alignment, and source weights from GloVe initialization. Two longer trials then fine-tuned the previous model. The selected 1,600-step checkpoint reached a weighted development MRR of 0.5820, compared with 0.5778 for the previous release. It used 38,400 positive draws, including 31,186 distinct pairs, from the pool of 276,179 available pairs. The encoder still has 859,232 parameters and ships with int8 weight matrices.

```powershell
$previous = Join-Path $env:TEMP 'yddgraph-v4.js'
git show 474a01f3965a85a6f4823d542939e94bb374e26f:search-model.js | Set-Content -LiteralPath $previous -Encoding utf8NoBOM
python -B -u training/train_tuned.py --initialization incumbent --incumbent $previous --epochs 0.16 --batch 24 --threads 4 --seed 271828 --warmup 0.05 --schedule cosine --weight-decay 0.006 --lr 0.00022 --embedding-lr 0.00007 --alignment 0.75 --mix 'wordnet=.30,squad=.23,qasc=.14,paws=.13,topics=.20' --hard-negatives 1 --eval-every 200 --select-from 1200 --output $candidate --metrics $metrics
node training/evaluate_search.js $previous $candidate
```

| Reserved evaluation | Previous MRR | Tuned MRR |
| --- | ---: | ---: |
| Weighted score, 820 queries | 0.5774 | 0.5861 |
| Topic paraphrases, 52 queries | 0.3399 | 0.3656 |
| SQuAD | 0.8227 | 0.8407 |
| QASC | 0.8221 | 0.8244 |
| WordNet | 0.2837 | 0.2598 |
| PAWS-Wiki | 0.9766 | 0.9740 |

The independent everyday-notes suite improved from 11 to 13 correct first results out of 20. SciFact first results improved from 30 to 32 out of 48, while recall@10 fell from 0.9167 to 0.8958. No vault content was used for training or these evaluations. [SciFact dataset and license](https://github.com/allenai/scifact)

The Matplotlib comparison takes a training directory with named `*.metrics.json` files and an optional browser timing JSON. Rerun this command as new results arrive to replace the PNG.

```powershell
python -B training/plot_search_benchmarks.py --training-directory $trialDirectory --timings $browserResults --output $figure
```

### Corpus and splits

- **Open English WordNet 2025** contributes 141,006 unique pairs built from terms, synonyms, and glosses. The expanded experiments share the earlier model's synset holdout exclusion, discard the 192 previously inspected synsets, and partition the remaining synsets into development and test. Open English WordNet Community and Princeton WordNet contributors. [Release downloads](https://en-word.net/downloads) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
- **SQuAD 1.1** contributes 87,597 question and context pairs from the official training split. The browser-length context includes the annotated answer and surrounding text. The official development articles are partitioned by article for development and test. Pranav Rajpurkar and coauthors. [SQuAD](https://rajpurkar.github.io/SQuAD-explorer/) · [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)
- **PAWS-Wiki Labeled Final** contributes 38,818 directed positive paraphrase pairs from the official train split. Annotated non-paraphrases that share an anchor provide harder negatives. Development and test use the publisher's corresponding splits. Google LLC. [Google PAWS data](https://github.com/google-research-datasets/paws) · [Dataset terms](https://huggingface.co/datasets/google-research-datasets/paws#licensing-information)
- **QASC** contributes 8,134 question and evidence pairs from the official train split. The official annotated validation data is partitioned by normalized primary support fact for development and test. Tushar Khot, Peter Clark, Michal Guerquin, Peter Alexander Jansen, and Ashish Sabharwal. [QASC](https://github.com/allenai/qasc) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
- **Original yddgraph topics** contribute 624 generated training pairs from the 52 original topic groups. `topics_dev.tsv` supplies 48 separately written development pairs. The original release's 52 held-out paraphrases remain a fixed comparison in `--test`. Public dataset downloads and their SHA-256 values are recorded in the output metadata.

## Reproduce the previous weights

Use Python 3.12, PyTorch 2.9.1 with CPU support, and NumPy. Run this command from the project root.

```sh
python training/train_search.py --steps 1100 --batch 24 --threads 4 --seed 271828
```

The script caches public training data in the system temporary directory. It writes `search-model.js` with the 859,232-parameter encoder, int8 matrices, a vocabulary, training details, and evaluation metrics. All training inputs come from the sources below.

## Training data and evaluation

- Open English WordNet 2025 provides English terms, synonyms, and definitions for 75,000 retrieval pairs. The Open English WordNet Community and Princeton WordNet contributors made this resource available under CC BY 4.0. The output identifies the dataset and the checksum of the downloaded release. [Release downloads](https://en-word.net/downloads) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
- The token table starts from Stanford GloVe's 50-dimensional Wikipedia 2014 and Gigaword 5 vectors. The script extracts the needed vocabulary rows from the Gensim data distribution, verifies the archive checksum, and projects the vectors to the model width. The contrastive objective includes a token-alignment term to preserve useful lexical semantics during training. [Stanford GloVe](https://nlp.stanford.edu/projects/glove/) · [Gensim data catalog](https://github.com/piskvorky/gensim-data/blob/master/list.json) · [PDDL](https://opendatacommons.org/licenses/pddl/1-0/)
- `topics.tsv` provides 52 original topic groups covering worldbuilding, game design, and general notes. Each group reserves a query paraphrase and a note for evaluation. These complete texts stay out of training. The topic names and general concepts are shared across the training and evaluation variants.
- The separate WordNet evaluation reserves synsets from training. Each evaluation retrieves one labeled match among held-out documents. The model artifact reports the shipped quantized weights alongside BM25, random initialization, and GloVe initialization. These measurements cover the two evaluation domains described here.

| Held-out evaluation | Queries and candidates | BM25 MRR | GloVe initialization MRR | Trained int8 MRR | Trained int8 recall@1 |
| --- | ---: | ---: | ---: | ---: | ---: |
| WordNet synsets | 192 | 0.2683 | 0.3270 | 0.3427 | 29.69% |
| Topic paraphrases | 52 | 0.1977 | 0.2752 | 0.3399 | 25.00% |

Late-interaction scoring follows ColBERT. Learned lookup for adjacent hashed n-grams draws on the conditional memory approach in Engram. [ColBERT](https://arxiv.org/abs/2004.12832) · [Engram](https://github.com/deepseek-ai/Engram)
