# Vision search data

The v7 vision corpus contains 1,947 public images. Every sample records its source ID, split, labels, caption, original attribution, license, and prepared image checksum. The dataset scripts write manifests and image bytes to a local cache.

| Source | Train | Dev | Test | Total | Labels |
| --- | ---: | ---: | ---: | ---: | --- |
| Open Images | 497 | 75 | 78 | 650 | 1,497 distinct verified tags |
| Fashion-MNIST | 400 | 100 | 100 | 600 | 10 garment classes |
| Denzi fantasy sprites | 348 | 50 | 52 | 450 | 259 distinct tags |
| Tiny Creatures | 0 | 125 | 0 | 125 | 127 distinct tags |
| MineRL BASALT | 84 | 16 | 20 | 120 | 4 episode objectives and 31 visually annotated training frames |
| Xbox México Minecraft screenshots | 2 | 0 | 0 | 2 | Nether and End |
| **Total** | **1,331** | **366** | **250** | **1,947** | |

The tag sources are multilabel. Counts include common tags such as “pixel art.”

## Reproduce the corpus

From the repository root, use Python 3.11 or newer with Pillow and OpenCV. The frozen image preparation used Python 3.12.10, Pillow 12.2.0, and OpenCV 5.0.0. Use an empty cache path for a fresh reproduction. The scripts verify upstream archive and annotation checksums where published or pinned. Their manifests record the exact sample IDs and prepared and source hashes for comparison.

```powershell
python -m pip install Pillow opencv-python
$visionCache = Join-Path $env:TEMP 'yddgraph-vision-cache'
python -B training/vision_data.py --cache $visionCache --source openimages --source fantasy --openimages 650 --denzi 450 --workers 14 --seed 271828 --size 224 --manifest common-fantasy-locked.json
python -B training/vision_fashion.py --cache $visionCache --train-per-class 40 --dev-per-class 10 --test-per-class 10
python -B training/vision_data.py --cache $visionCache --source minecraft --minecraft 120 --workers 5 --seed 271828 --size 224 --manifest minecraft-labelled.json
$manifests = @(
  (Join-Path $visionCache 'common-fantasy-locked.json'),
  (Join-Path $visionCache 'fashion-mnist.json'),
  (Join-Path $visionCache 'minecraft-labelled.json')
)
```

The frozen corpus checksums below hash the ordered manifest item rows as UTF-8 `id<TAB>split<TAB>sha256<LF>`.

| Manifest | Item checksum (SHA-256) |
| --- | --- |
| `common-fantasy-locked.json` | `930136d1e9f11e4a3cbb985a382a1963a325d7d1d7f1f7f78c04dd412a30a6c8` |
| `fashion-mnist.json` | `eb0d17a9a3cc266e19d00297dff619aea65ffc487503809679376ea46cb7e11f` |
| `minecraft-labelled.json` | `2ee25e36513e35e955509baa6cc89dda1154d4839991f62c971ae971a1a2d27c` |

- Open Images uses 650 standard photographs from the publisher’s validation image mirror. It balances the selection across a fixed list of preferred labels and includes up to 16 positive human-verified tags for each photograph. Images require an identified photographer and CC BY 2.0 metadata. Annotations are CC BY 4.0. The same photographer stays in one split. Captions are generated from verified labels and may include a short original title. [Open Images download and license documentation](https://storage.googleapis.com/openimages/web/download.html)
- Fashion-MNIST uses 40 training, 10 dev, and 10 official test samples for each of the ten garment classes. Train and dev use separate samples drawn from the official training partition. A pixel hash filters duplicates across all partitions. Labels cover T-shirts, trousers, pullover sweaters, dresses, coats, sandals, shirts, sneakers, bags, and ankle boots. Zalando Research distributes Fashion-MNIST under MIT. [Fashion-MNIST](https://github.com/zalandoresearch/fashion-mnist)
- Fantasy sprite data uses 450 assets from Denzi’s CC0 archive and 125 from Clint Bellanger’s CC0 Tiny Creatures archive. Denzi’s directory families stay together and source filenames supply the asset labels. Tiny Creatures labels follow the published tilesheet’s order and all 125 tiles stay together in dev. These samples cover labeled pixel art assets and creatures. [Denzi’s public-domain art](https://opengameart.org/content/denzis-public-domain-art) · [Tiny Creatures](https://opengameart.org/content/tiny-creatures)
- The Minecraft sample uses actual gameplay frames from version 2 of the MineRL BASALT MIT dataset release. It samples each preferred episode at four fixed time fractions and omits nearly uniform frames. The collector fetches only ZIP ranges needed for selected videos, verifies ZIP member CRCs, and records video hashes and frame indices. The 120 frames come from village-house building and animal-pen building (32 each), cave finding and waterfall building (28 each). Split groups keep a world seed together across all clips and tasks. `vision_basalt_labels.json` holds 31 authored visual annotations keyed by public frame IDs, applied to train only. Remaining frame labels describe the episode objective, which may be out of frame. The dev and test splits each cover a subset of the four tasks. [BASALT v2 archive and MIT license](https://zenodo.org/records/8021960) · [Minecraft usage guidelines](https://www.minecraft.net/en-us/usage-guidelines)
- Two additional Minecraft screenshots show the Nether and End. Xbox México supplied the original video, and each file has a reviewed CC BY 3.0 source license. Both screenshots remain in the same training group. [Nether screenshot](https://commons.wikimedia.org/wiki/File:Screenshot_from_the_Minecraft_Nether.png) · [End screenshot](https://commons.wikimedia.org/wiki/File:Screenshot_from_the_Minecraft_End.png)

The Open Images, fantasy, and Minecraft collectors filter identical decoded pixels and reject near-duplicate images within the same source group. They assign splits by hashing each group with the same seed. All three manifests use only the public sources above.

## Browser ranking

Smart searches graph text and can add up to three confident visual matches. Images searches local attachment pixels using general TinyCLIP embeddings. Categories applies a small learned score adjustment for visual classes. The image-node menu also finds visually similar attachments using image embeddings. A search result opens the node that owns the attachment.

The image encoder is the q4 TinyCLIP ViT tower, and the text encoder is its q8 tower. The image tower prefers WebGPU and falls back to WASM. The q8 text tower uses WASM. The browser worker indexes content hashes once, skips repeat image decoding and model execution, and reuses raw embeddings through IndexedDB on later visits. Each node retains its own result even when it shares an image with another node. Model files are fetched from the site origin on demand. Image bytes are decoded and searched in the browser.

The split ONNX towers use the published MIT checkpoint at revision 9463a9c508a344c837ffefe9d724f3827bf2dc79. Their hashes are in the static model manifest. Both map into 512 shared dimensions. The browser keeps the v6 graph-note retriever for note semantics. [TinyCLIP source and license](https://github.com/wkcn/TinyCLIP) · [Pinned ONNX conversion](https://huggingface.co/onnx-community/TinyCLIP-ViT-8M-16-Text-3M-YFCC15M-ONNX/tree/9463a9c508a344c837ffefe9d724f3827bf2dc79)

## Train and evaluate the category reranker

The base image and text towers stay frozen. The category experiments train zero-initialized residual adapters with a multi-positive contrastive loss. Caption aliases and shared class labels can match multiple images in a batch. The released rank-48 image adapter has 49,152 trainable parameters. Its score adjustment is capped at 0.035 cosine units. The general and image-similarity modes use raw cosine ranking. Local graph image checks favored raw ranking for open-ended descriptions.

Use ONNX Runtime, NumPy, Tokenizers, Pillow, and PyTorch. The frozen training run used ONNX Runtime 1.20.1 and PyTorch 2.9.1. From the repository root, after preparing the manifests shown above, run the split encoders in the vision directory.

```powershell
$features = Join-Path $visionCache 'v7-frozen-features.npz'
python -B training/train_vision.py extract --manifest $manifests --processor vision --image-model vision/image_q4.onnx --text-model vision/text_q8.onnx --threads 5 --output $features
python -B training/train_vision.py train --features $features --branch image --rank 32 --epochs 15 --lr .002 --anchor .45 --output (Join-Path $visionCache 'v7-image32.json') --metrics (Join-Path $visionCache 'v7-image32.metrics.json')
python -B training/train_vision.py train --features $features --branch image --rank 48 --epochs 18 --lr .001 --anchor .65 --output (Join-Path $visionCache 'v7-image48.json') --metrics (Join-Path $visionCache 'v7-image48.metrics.json')
python -B training/train_vision.py train --features $features --branch dual --rank 32 --epochs 16 --lr .0008 --anchor .70 --output (Join-Path $visionCache 'v7-dual32.json') --metrics (Join-Path $visionCache 'v7-dual32.metrics.json')
$trials = 'v7-image32.json','v7-image48.json','v7-dual32.json' | ForEach-Object { Join-Path $visionCache $_ }
$adapter = Join-Path $visionCache 'v7-bounded-adapter.json'
python -B training/train_vision.py calibrate --features $features --adapters $trials --output $adapter
python -B training/train_vision.py evaluate --features $features --adapters $adapter --output (Join-Path $visionCache 'v7-bounded-public-test.json')
```

The development-only calibration tries bounded mixtures of the three adapters. The selected adapter adjusts the raw score by 45% of the learned difference, capped at 0.035 in either direction. The public test reflects a maximum of 180 fixed queries per source.

| Public test gallery | Queries | Raw TinyCLIP MRR | Categories MRR |
| --- | ---: | ---: | ---: |
| Open Images | 180 | .7245 | .7214 |
| Fashion-MNIST | 20 | .4237 | .8208 |
| Fantasy sprites | 63 | .2315 | .2592 |
| Minecraft | 7 | .6871 | .6871 |
