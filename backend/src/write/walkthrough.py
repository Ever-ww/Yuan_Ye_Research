"""A fixed, dependency-light paper. Never register it in a user's project store."""

from io import BytesIO
from zipfile import ZIP_DEFLATED, ZipFile


MAIN = "main.tex"
SOURCES = {
    MAIN: r"""\documentclass[11pt]{article}
\title{Sparse Attention for Long Sequences}
\author{YY Research}
\date{}
\begin{document}
\maketitle

\begin{abstract}
Sparse attention reduces the cost of processing long sequences.
We count the number of pairs in a simple block pattern.
\end{abstract}

\input{sections/analysis}
\end{document}
""",
    "sections/analysis.tex": r"""\section{Counting attention pairs}
Split a sequence of length $n$ into blocks of size $w$,
where $w$ divides $n$. Each token attends to all tokens
in the same block, including itself. The number of pairs is
\[
  P(n,w) = \frac{n}{w}\,w^2 = nw.
\]
For $n=1024$ and $w=64$, this pattern uses one sixteenth
as many pairs as full attention.

\begin{center}
\begin{tabular}{lr}
\hline
Pattern & Pairs \\ \hline
Full attention & 1,048,576 \\
Block attention & 65,536 \\ \hline
\end{tabular}
\end{center}

This calculation does not measure runtime or model quality.
""",
}


def archive():
    buffer = BytesIO()
    with ZipFile(buffer, "w", ZIP_DEFLATED) as bundle:
        for path, source in SOURCES.items():
            bundle.writestr(path, source)
    return buffer.getvalue()
