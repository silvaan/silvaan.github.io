"""Build src/lib/residual-data.json for the Residual Stream simulation.

Runs GPT-2 small on a few prompts and records, at the last position only:
  - how much each attention and each feed-forward (MLP) layer writes into the
    residual stream (the norm of its output),
  - the logit lens: the next-token guess read off the stream after the
    embedding and after every attention and every MLP (25 readouts), by
    applying the final layer norm and the unembedding,
  - ablations: the final guess when one layer's write at the last position is
    replaced by its average over many positions of ordinary text (mean
    ablation), for each attention and each MLP.

    python -I scripts/build-residual-data.py
"""

import json
import pathlib

import torch
from transformers import GPT2LMHeadModel, GPT2TokenizerFast

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / 'src' / 'lib' / 'residual-data.json'

PROMPTS = [
    ('paris', 'The Eiffel Tower is in the French city of'),
    ('einstein', 'Albert Einstein was famous for his theory of'),
    ('fuji', 'Mount Fuji is the tallest mountain in'),
    ('names', 'When Mary and John went to the store, John gave a drink to'),
    ('months', 'January, February, March,'),
    ('water', 'Water is made of hydrogen and'),
    ('york', 'The Statue of Liberty is in New'),
    ('thanks', 'Thank you very'),
]

# ordinary text for the mean ablation: what a layer writes "on average"
BACKGROUND = (
    'The history of the region goes back thousands of years. Farmers grew wheat and barley in the valleys, '
    'while traders carried salt and cloth along the rivers. In the nineteenth century a railway reached the '
    'town, and with it came factories, schools and a small newspaper. Today most people work in services, '
    'and visitors come in the summer to walk in the hills and swim in the lake. The weather is mild, with '
    'rain in the autumn and snow on the mountains in winter. She opened the door, looked at the empty room '
    'and sat down by the window to read the letter again.'
)

TOP = 5
R = lambda v: round(float(v), 3)


def main():
    dev = 'cuda' if torch.cuda.is_available() else 'cpu'
    tok = GPT2TokenizerFast.from_pretrained('gpt2')
    model = GPT2LMHeadModel.from_pretrained('gpt2').to(dev).eval()
    tr = model.transformer
    L = len(tr.h)

    def run(ids, patch=None):
        """Forward pass recording attention / MLP outputs at every position.
        `patch = (layer, 'attn' | 'mlp', vector)` replaces that output at the last position."""
        rec = {}
        hooks = []
        for l, block in enumerate(tr.h):
            for kind, mod in (('attn', block.attn), ('mlp', block.mlp)):
                def hook(m, inp, out, l=l, kind=kind):
                    o = out[0] if isinstance(out, tuple) else out
                    if patch and patch[0] == l and patch[1] == kind:
                        o = o.clone()
                        o[0, -1] = patch[2]
                        out = (o,) + tuple(out[1:]) if isinstance(out, tuple) else o
                    rec[(l, kind)] = o[0].detach()
                    return out
                hooks.append(mod.register_forward_hook(hook))
        with torch.no_grad():
            o = model(ids, output_hidden_states=True)
        for h in hooks:
            h.remove()
        return o, rec

    # mean of each layer's write over the background text
    bg_ids = tok(BACKGROUND, return_tensors='pt').input_ids.to(dev)
    _, bg = run(bg_ids)
    mean = {k: v[1:].mean(0) for k, v in bg.items()}  # skip the first position, it is special

    def lens(vec):
        logits = model.lm_head(tr.ln_f(vec))
        return torch.softmax(logits.float(), -1)

    # every token shown is stored once, in `vocab`, and referred to by its index
    vocab, where = [], {}

    def word(j):
        w = tok.decode([int(j)])
        if w not in where:
            where[w] = len(vocab)
            vocab.append(w)
        return where[w]

    def top(p, n=TOP, digits=3):
        v, i = p.topk(n)
        return [[word(j), round(float(x), digits)] for x, j in zip(v, i)]

    out = {'model': 'gpt2', 'layers': L, 'd': model.config.n_embd, 'prompts': []}
    for pid, text in PROMPTS:
        ids = tok(text, return_tensors='pt').input_ids.to(dev)
        o, rec = run(ids)
        final = torch.softmax(o.logits[0, -1].float(), -1)
        ans = int(final.argmax())
        # rebuild the stream at the last position: embedding, then + attn, + mlp per layer
        x = o.hidden_states[0][0, -1]
        stream = [x]
        writes = []
        for l in range(L):
            a, m = rec[(l, 'attn')][-1], rec[(l, 'mlp')][-1]
            x = x + a
            stream.append(x)
            x = x + m
            stream.append(x)
            writes.append([R(a.norm()), R(m.norm())])
        def readout(v):
            p = lens(v)
            return {'top': top(p), 'ans': R(p[ans]), 'rank': int((p > p[ans]).sum()) + 1}

        def brief(v):
            """A shorter readout for the stream after a removed layer: [top 3, the answer's share]."""
            p = lens(v)
            return [top(p, 3, 2), round(float(p[ans]), 2)]
        reads = [readout(v) for v in stream]
        size = [R(v.norm()) for v in stream]
        # the last readout must match the model's own output
        assert vocab[reads[-1]['top'][0][0]] == tok.decode([ans])
        # one write replaced by its average; the stream is read again from that station on
        abl = []
        for l in range(L):
            row = []
            for k, kind in enumerate(('attn', 'mlp')):
                _, rec2 = run(ids, (l, kind, mean[(l, kind)]))
                x2 = o.hidden_states[0][0, -1]
                after = []
                for l2 in range(L):
                    for k2, kind2 in enumerate(('attn', 'mlp')):
                        x2 = x2 + rec2[(l2, kind2)][-1]
                        if (l2, k2) >= (l, k):
                            after.append(brief(x2))
                row.append(after)
            abl.append(row)
        words = [tok.decode([int(t)]) for t in ids[0]]
        out['prompts'].append({
            'id': pid, 'text': text, 'tokens': words, 'answer': word(ans),
            'size': size, 'writes': writes, 'reads': reads, 'ablate': abl,
        })
        first = next(k for k, r in enumerate(reads) if r['rank'] == 1)
        worst = min(((l, k, abl[l][k][-1][1]) for l in range(1, L) for k in range(2)), key=lambda t: t[2])
        print(f'{pid:7s} → {tok.decode([ans])!r:10} p={reads[-1]["ans"]:.2f}  top-1 from readout {first}'
              f'  biggest ablation past layer 1: L{worst[0] + 1} {"attn" if worst[1] == 0 else "mlp"} → p={worst[2]:.3f}')
        for l in range(1, L):
            for k in range(2):
                f = abl[l][k][-1]
                if f[1] < 0.6 * reads[-1]['ans'] or vocab[f[0][0][0]] != tok.decode([ans]):
                    print(f'   L{l + 1} {"attn" if k == 0 else "mlp "} → ' + ', '.join(f'{vocab[w]!r} {q:.2f}' for w, q in f[0]))
    out['vocab'] = vocab
    OUT.write_text(json.dumps(out, ensure_ascii=False, separators=(',', ':')))
    print(f'wrote {OUT} ({OUT.stat().st_size // 1024} KiB)')


if __name__ == '__main__':
    main()
