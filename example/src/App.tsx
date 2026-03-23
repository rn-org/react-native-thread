import { useEffect, useState } from 'react';
import { Alert, Pressable, Text, View, StyleSheet } from 'react-native';
import {
  runOnJS,
  createThread,
  getThreads,
  destroyThread,
  type ThreadInfo,
} from '@rn-org/react-native-thread';

const isPrime = async (num: number): Promise<string> => {
  await new Promise((resolve) => setTimeout(resolve, 1000));
  if (num <= 1) return 'Not Prime';

  for (let i = 2; i < num; i++) {
    if (num % i === 0) {
      return 'Not Prime';
    }
  }

  return 'Prime';
};

export default function App() {
  const [result, setResult] = useState<string>('waiting...');
  const [error, setError] = useState<string | null>(null);
  const [threads, setThreads] = useState<ThreadInfo[]>([]);

  useEffect(() => {
    // 1. Shared background thread (auto-named "RNOrgThread")
    runOnJS(
      (args) => {
        console.log('[runOnJS] greeting:', args.greeting);
      },
      { greeting: 'hello from main thread' }
    );

    // 2. Named dedicated thread
    const thread = createThread('MyThread');

    thread
      .run(
        async (args, resolve) => {
          const _result = await args.isPrime(args.num);
          resolve(`${args.num} is ${_result}`);
        },
        {
          label: 'Result',
          num: 17,
          isPrime,
        }
      )
      .then((data) => {
        setResult(data as string);
      })
      .catch((err: Error) => {
        console.warn('[MyThread] error:', err.message);
        setError(err.message);
      });

    // Snapshot thread list after creation
    setThreads(getThreads());

    return () => {
      thread.destroy();
    };
  }, []);

  function handleShowThreads() {
    const info = getThreads();
    setThreads([...info]);
    Alert.alert(
      'Running Threads',
      info.length === 0
        ? 'No active threads.'
        : info.map((t) => `#${t.id}  ${t.name}`).join('\n')
    );
  }

  function handleDestroyByName() {
    destroyThread('MyThread');
    setThreads(getThreads());
    Alert.alert('Destroyed', 'Thread "MyThread" destroyed (if it existed).');
  }

  return (
    <View style={styles.container}>
      <Text style={styles.heading}>React Native Thread</Text>
      <Text style={styles.body}>Result from background thread:</Text>
      <Text style={styles.result}>{result}</Text>
      {error && <Text style={styles.error}>Error: {error}</Text>}

      <Text style={styles.body}>Active threads: {threads.length}</Text>
      {threads.map((t) => (
        <Text key={t.id} style={styles.threadRow}>
          #{t.id} {t.name}
        </Text>
      ))}

      <Pressable
        style={({ pressed }) => [
          styles.button,
          pressed && styles.buttonPressed,
        ]}
        onPress={handleShowThreads}
      >
        <Text style={styles.buttonText}>Show Threads</Text>
      </Pressable>

      <Pressable
        style={({ pressed }) => [
          styles.button,
          styles.buttonDanger,
          pressed && styles.buttonPressed,
        ]}
        onPress={handleDestroyByName}
      >
        <Text style={styles.buttonText}>Destroy "MyThread"</Text>
      </Pressable>

      <Pressable
        style={({ pressed }) => [
          styles.button,
          pressed && styles.buttonPressed,
        ]}
        onPress={() =>
          Alert.alert('React Native', 'This is an alert from the main thread!')
        }
      >
        <Text style={styles.buttonText}>Show Alert</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#fff',
  },
  heading: {
    fontSize: 20,
    fontWeight: '600',
    marginBottom: 8,
  },
  body: {
    fontSize: 14,
    color: '#555',
  },
  result: {
    fontSize: 16,
    fontWeight: '500',
    marginTop: 8,
    marginBottom: 16,
    color: '#000',
  },
  error: {
    fontSize: 14,
    fontWeight: '500',
    color: '#c0392b',
    marginBottom: 16,
  },
  threadRow: {
    fontSize: 13,
    color: '#444',
    fontFamily: 'monospace',
    marginVertical: 2,
  },
  button: {
    marginTop: 12,
    backgroundColor: '#000',
    paddingHorizontal: 28,
    paddingVertical: 12,
    borderRadius: 8,
  },
  buttonDanger: {
    backgroundColor: '#c0392b',
  },
  buttonPressed: {
    opacity: 0.7,
  },
  buttonText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
  },
});
