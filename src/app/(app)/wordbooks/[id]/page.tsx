import WordbookClient from "./wordbook-client";

export default async function WordbookPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <WordbookClient key={id} id={id} initialBook={null} />;
}
