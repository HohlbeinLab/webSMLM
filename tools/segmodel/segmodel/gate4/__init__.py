"""Gate 4 (blind human annotation of real fields): `fields` writes the handout for the annotators and the private key
(`python -m segmodel.gate4 export`), `score` scores the label TIFFs the annotators return against each method's masks,
with block-bootstrap intervals (`python -m segmodel.gate4 score`); both run from tools/segmodel. Not a pipeline step
(no entry in cli.COMMANDS, no marker)."""
