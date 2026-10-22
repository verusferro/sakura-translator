# Store an ONNX model's float weights as fp16 (initializer fp16 + Cast to fp32 node): half the size, compute stays fp32.
# ORT constant-folds the Casts when it builds the session, so the output differs by at most ~2/255 per pixel (AOT) and
# speed is unchanged. Used for models/inpaint/aot_f16w.onnx: 23,068,213 → 11,731,381 bytes.
#   python3 tools/aot-fp16.py aot.onnx models/inpaint/aot_f16w.onnx      (pip install onnx numpy)
import os, sys
import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

src, dst = sys.argv[1], sys.argv[2]
m = onnx.load(src)
g = m.graph
inits, casts = [], []
for init in g.initializer:
    if init.data_type == TensorProto.FLOAT and np.prod(init.dims) >= 256:
        a = numpy_helper.to_array(init)
        if np.abs(a).max() > 60000:  # would overflow fp16
            inits.append(init)
            continue
        h16 = numpy_helper.from_array(a.astype(np.float16), init.name + "__f16")
        inits.append(h16)
        casts.append(helper.make_node("Cast", [h16.name], [init.name], to=TensorProto.FLOAT, name=init.name + "__cast"))
    else:
        inits.append(init)
del g.initializer[:]
g.initializer.extend(inits)
nodes = list(g.node)
del g.node[:]
g.node.extend(casts + nodes)  # casts first: topological order
onnx.save(m, dst)
print(dst, len(casts), "weights converted,", os.path.getsize(dst), "bytes")
