import {normalize, buildSessions} from './model.js';

self.onmessage = async ({data: {files}}) => {
  const events = [], issues = [];
  try {
    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
      const file = files[fileIndex];
      const reader = file.stream().getReader();
      const decoder = new TextDecoder();
      // Duplicate filenames are distinct sources too.
      const source = `${fileIndex + 1} · ${file.name}`;
      let pending = '', lineNumber = 0, bytes = 0;
      const consume = line => {
        lineNumber++;
        if (lineNumber === 1) line = line.replace(/^\uFEFF/, '');
        if (!line.trim()) return;
        try { events.push(normalize(JSON.parse(line), source, lineNumber, events.length)); }
        catch (error) { issues.push({source, line: lineNumber, message: error.message}); }
      };
      while (true) {
        const {value, done} = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        pending += decoder.decode(value, {stream: true});
        let offset = 0, newline;
        while ((newline = pending.indexOf('\n', offset)) !== -1) {
          consume(pending.slice(offset, newline)); offset = newline + 1;
        }
        pending = pending.slice(offset);
        self.postMessage({type: 'progress', file: file.name, index: fileIndex + 1, count: files.length, bytes, size: file.size});
      }
      pending += decoder.decode();
      if (pending.trim()) consume(pending);
    }
    const sessions = buildSessions(events);
    self.postMessage({type: 'result', sessions, issues, count: events.length});
  } catch (error) {
    self.postMessage({type: 'error', message: error.message});
  }
};
