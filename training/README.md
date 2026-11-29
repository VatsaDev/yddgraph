# Search model training

The browser search model uses a 48-dimensional token embedding, a single four-head self-attention block, and a 32-dimensional normalized embedding for each output token. It adds learned hashed bigram and trigram vectors to the input sequence. Retrieval ranks document tokens using cosine similarity and averages the strongest document-token match for each query token. Training directly optimizes these scores with in-batch contrastive negatives.

## Reproduce the weights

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
